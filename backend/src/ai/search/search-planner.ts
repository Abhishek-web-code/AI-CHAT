import { env } from "../../config/env";
import { groqProvider, type ChatMessage } from "../providers/groq.provider";
import { TtlCache, hashKey } from "../../utils/ttl-cache";

export interface SearchPlan {
  search: boolean;
  query: string;
  news: boolean;
}

const NEWS_WORDS =
  /\b(match|score|result|won|win|lost|beat|news|latest|today|yesterday|tomorrow|this week|election|poll|price|rate|weather|live|update|announced|launch|released?|aaj|kal|abhi|taaza|khabar|jeeta|haara|chunav)\b/i;
const NO_SEARCH =
  /^(hi+|hello|hey|thanks?|thank you|ok(ay)?|bye|good (morning|night|evening)|namaste|dhanyavaad|shukriya|kaise ho|how are you)[\s!.?]*$/i;

/** "wrong answer", "galat hai"…: a complaint about the last answer, not a new question. */
const COMPLAINT = /^(that'?s |this is |it'?s |ye |yeh |jawab |answer )?(wrong|incorrect|not (correct|right)|galat|glat|sahi nahi|shi nahi|thik nahi)( answer| jawab| hai| h| he| ho| bataya| btaya| info)*[\s!.?]*$/i;
export const isComplaint = (text: string) => COMPLAINT.test(text.trim());
/** Follow-ups that need the earlier question: "this match", "inka", "he"… */
const FOLLOW_UP = /\b(this|that|these|those|he|she|him|her|his|they|them|their|isme|iska|iski|iske|uska|uski|uske|inka|inki|inke|unka|unki|unke|ye|yeh|wo|woh|vo)\b/i;

/** Used when the planner model is unavailable: search anything that looks like a question. */
const planCache = new TtlCache<SearchPlan>(10 * 60_000);

function heuristic(question: string, previous: string, hasFiles: boolean, earlier: string = previous): SearchPlan {
  const q = question.trim();
  // With files in the chat, most short questions are about the files: search only for clear news/facts.
  if (hasFiles && !NEWS_WORDS.test(q)) return { search: false, query: "", news: false };
  // "wrong answer hai": search the question it was about again.
  if (COMPLAINT.test(q) && earlier) return { search: true, query: earlier.slice(0, 200), news: NEWS_WORDS.test(earlier) };
  const code = /```|\bfunction\b|=>|;\s*$|\bconsole\.|\bdef \w+\(|[{}]{2}/.test(q);
  const math = /^[\d\s+\-*/^().=x]+$/i.test(q);
  const search = q.length >= 8 && !NO_SEARCH.test(q) && !code && !math;
  const query = earlier && (q.length < 40 || FOLLOW_UP.test(q)) ? `${earlier} ${q}` : q;
  return { search, query: query.slice(0, 200), news: NEWS_WORDS.test(q) || NEWS_WORDS.test(earlier) && FOLLOW_UP.test(q) };
}

function today() {
  return new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
}

/**
 * Decides whether the latest message needs a web search and writes a standalone
 * English query for it (resolving follow-ups like "uska score kya tha?").
 */
export async function planSearch(
  history: { role: string; content: string }[],
  question: string,
  known: { question: string; answer: string }[] = [],
  files: string[] = [],
): Promise<SearchPlan> {
  const previous = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
  // The last real question (not "wrong answer hai"), for the fallback when the planner is down.
  const earlier = [...history].reverse().find((m) => m.role === "user" && !COMPLAINT.test(m.content.trim()))?.content ?? "";
  if (!question.trim() || NO_SEARCH.test(question.trim())) return { search: false, query: "", news: false };

  const recent = history.slice(-4).map((m) => `${m.role}: ${m.content.slice(0, 400)}`).join("\n");
  const key = hashKey(today(), recent, question, known.map((k) => [k.question, k.answer]), files);
  const cached = planCache.get(key);
  if (cached) return cached;
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `Today is ${today()}. You decide whether answering the user's latest message needs a web search.`,
        "Search (true) for: facts about real people, places, organizations; dates, birthdays, ages; office holders; sports matches, scores and results; news and current events; prices, rates, weather; anything that may have changed recently or that you might not know exactly.",
        "No search (false) for: greetings, small talk, coding, math and calculations, today's date/day/time (it is given above), date arithmetic like days between two given dates, writing, translation, explanations of general concepts, opinions, or questions about earlier messages in this chat.",
        "Facts (who, what, where, when, how many) about people, places, books, history, science or records DO need a search, even well-known ones: the results include Wikipedia, so the answer can be checked against it.",
        "query: one short standalone English web search query (resolve follow-ups using the conversation; include names, places and dates; for recent events add the month and year).",
        "news: true if it is about a recent event, match, result, announcement or news.",
        ...(files.length
          ? [
              `The user attached these files earlier in this chat: ${files.join(", ")}. If the latest message is about these files (their content, a summary, a translation or a question they answer), set search to false. Questions about other things (people, news, dates...) still need a search.`,
            ]
          : []),
        ...(known.length
          ? [
              "The team has these verified answers. If one of them fully answers the latest message (the same question, not just the same person or topic), set search to false:",
              ...known.map((k) => `- Q: ${k.question.slice(0, 300)} | A: ${k.answer.slice(0, 300)}`),
            ]
          : []),
        'Reply with JSON only, like {"search":true,"query":"...","news":false}',
      ].join("\n"),
    },
    { role: "user", content: `Conversation:\n${recent || "(none)"}\n\nLatest message: ${question.slice(0, 1500)}` },
  ];

  try {
    const r = await groqProvider.chat(messages, { model: env.QUERY_REWRITE_MODEL || undefined, task: "helper", webSearch: false, temperature: 0, maxTokens: 600 });
    const text = r.content.replace(/<think>[\s\S]*?<\/think>/g, "");
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!json) throw new Error("no JSON in reply");
    const p = JSON.parse(json) as Partial<SearchPlan>;
    const query = String(p.query ?? "").trim().slice(0, 200);
    const plan = { search: Boolean(p.search) && query.length > 0, query, news: Boolean(p.news) };
    planCache.set(key, plan);
    return plan;
  } catch (err) {
    console.warn("[search] planner failed, using heuristic:", (err as Error).message);
    return heuristic(question, previous, files.length > 0, earlier);
  }
}
