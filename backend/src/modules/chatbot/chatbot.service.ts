import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { groqProvider, type ChatMessage } from "../../ai/providers/groq.provider";
import { buildContext, retrieve, type Source } from "../../ai/rag/retriever";
import { rewriteQuery } from "../../ai/rag/query-rewriter";
import { detectLanguage, languageInstruction, retryLanguageNote, wrongLanguage, type ReplyLanguage } from "../../utils/language";
import { env } from "../../config/env";
import { deleteSessionFiles, isDocument, isImage, parseAttachments, saveImages, toDataUrl, type Attachment } from "./attachments";
import { resolveDocuments, retrieveFromDocuments } from "./chat-documents";
import type { SearchHit } from "../../ai/rag/vector-store";
import { isComplaint, planSearch, type SearchPlan } from "../../ai/search/search-planner";
import { findVerified, type VerifiedMatch } from "../verified/verified.service";
import { formatResults, webSearch, type WebResult } from "../../ai/search/web-search";
import { factCheck, fixNote, needsFactCheck } from "../../ai/fact-check";
import { compute, computeSection, todayIso } from "../../ai/tools/compute";
import { assertWithinLimit } from "./usage-limit";
import { canUse as canUseKb } from "../knowledge-base/knowledge-base.service";
import { cacheKey, forgetMessage, getAnswer, isLive, isStandalone, linkMessage, putAnswer, type CachedAnswer } from "./answer-cache";

const HISTORY_LIMIT = 20;

function today() {
  return new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
}

function generalPrompt(webCitations = false) {
  return [
    "You are a helpful AI assistant for the AI Training Platform. Answer clearly and concisely.",
    `Today's date is ${today()}.`,
    "Your memory of facts can be wrong or outdated. Before answering any factual question about real people, places, organizations, dates (birthdays, anniversaries, deadlines), numbers, statistics, office holders, prices, news or events, use web search and answer from what you find, preferring the most recent reliable sources. Do not answer such questions from memory alone.",
    "If the user says your answer is wrong, do not insist: search again, check carefully, and correct yourself if the user is right.",
    "If you could not verify a fact, say that you are not sure instead of guessing.",
    ...(webCitations ? [] : ["Do not add numbered citations like [1] in your answer."]),
    "Do not include citation markers like 【1†L1-L5】 in your answer.",
  ].join(" ");
}

function webSection(query: string, results: WebResult[], offset = 0) {
  return [
    "",
    `Web search results (searched just now for "${query}"):`,
    formatResults(results, offset),
    "",
    "Rules for using these results:",
    "- Answer from these results; they are newer than your memory. If they conflict with what you remember, trust the results.",
    "- Prefer the most recent and most reliable sources; check the dates. Give exact names, numbers, scores and dates as written.",
    "- Scores: live blogs and match reports list both teams' innings and often older matches. Give a score for a team only when the result clearly says it is that team's score in that match (e.g. 'India 363/5' or 'India scored…'); never give one team's total as the other's. For a match still being played, give the newest score with its over count; if results disagree, say so and give the newest one.",
    "- Cite the results you used, like [1] or [2][3], right after the sentence they support. Use only these numbers.",
    "- If the results do not contain the answer but it is well-established general knowledge (geography, history, science, famous people), answer from your own knowledge without citing anything. Do not mention the search or the results, and do not say you could not find a source.",
    "- If the question is about something recent or exact (news, scores, prices, office holders) and the results do not contain it, say you could not find it, and give only what you are sure of.",
    "- For news and headlines: report each story only as the results describe it. Do not add places, causes, numbers or other details that are not written in the results (e.g. do not call a 'mine blast' a 'rail accident'). Prefer stories reported by several outlets ('Also reported') and by established outlets. Put [n] after every story.",
    "- When asked for the top news or headlines: pick the 6-8 most important stories (national news first), skip routine items (horoscopes, daily gold/fuel prices, registration links, live-blog teasers), and give each a short headline plus one line of context taken from its results.",
  ].join("\n");
}

function verifiedSection(matches: VerifiedMatch[]) {
  return [
    "",
    "VERIFIED ANSWERS — confirmed correct by the team. They take priority over your memory, web results and documents:",
    ...matches.map((m, i) => `[V${i + 1}] Q: ${m.question}\n     A: ${m.answer}`),
    "",
    "These were found because the questions look similar; check whether each one really answers what the user asked now.",
    "- If one does, answer with it: you may rephrase and use the user's language, but keep names, numbers and dates exactly, never contradict it, and put its label (like [V1]) right after the sentence that uses it.",
    "- If none answers the question, ignore them and do not mention them. Still never state anything that contradicts them.",
  ].join("\n");
}

const toVerifiedSources = (matches: VerifiedMatch[]): Source[] =>
  matches.map((m, i) => ({
    n: i + 1,
    documentId: m.id,
    fileName: "Verified answer",
    page: null,
    score: Number(m.score.toFixed(3)),
    snippet: `Q: ${m.question}\nA: ${m.answer}`.slice(0, 400),
    verified: true,
  }));

const toWebSources = (results: WebResult[], offset = 0): Source[] =>
  results.map((r, i) => ({
    n: i + 1 + offset,
    documentId: "",
    fileName: r.title,
    page: null,
    score: 0,
    snippet: [r.source, r.date ? new Date(r.date).toDateString() : "", r.snippet].filter(Boolean).join(" · ").slice(0, 400),
    url: r.url,
    ...(r.image ? { image: r.image } : {}),
  }));

function docsSection(fileNames: string[], context: string) {
  return [
    "",
    `The user attached these files to this chat: ${fileNames.join(", ")}.`,
    "Rules for questions about the attached files:",
    "- Answer from the file excerpts below. Quote numbers, names, dates and amounts exactly as written.",
    "- Cite the excerpt numbers you used, like [1] or [2][3], right after the sentence they support.",
    "- If the files do not contain the answer, say so clearly. You may then add general knowledge, but say it is not from the file.",
    "- For summaries, cover the main points of the excerpts.",
    "",
    "File excerpts:",
    context || "(no matching excerpts for this question)",
  ].join("\n");
}

function ragPrompt(kbName: string, context: string, englishQuestion?: string | null) {
  return [
    `You are an assistant that answers questions using ONLY the "${kbName}" knowledge base excerpts below (plus any files the user attached in this chat).`,
    `Today's date is ${today()}.`,
    "Rules:",
    "- Use only facts stated in the excerpts. Do not use outside knowledge and do not guess.",
    "- Quote numbers, names, dates and amounts exactly as written in the excerpts.",
    "- Always cite the excerpt numbers you used, like [1] or [2][3], right after the sentence they support. Every factual sentence needs a citation.",
    "- If the excerpts do not contain the answer, say clearly that it is not in the knowledge base. Do not make up an answer.",
    "- If the user attached an image, you may also describe and use what is visible in that image.",
    "- An excerpt marked EXPIRED or OLD comes from a document that may no longer apply. Still answer from it, but say in one short sentence which document and date it is from and that the user should confirm it is still current. If excerpts from a newer and an older version disagree, prefer the newer one and mention the difference.",
    "",
    ...(englishQuestion ? ["", `The user's latest question in English: "${englishQuestion}"`] : []),
    "",
    "Knowledge base excerpts:",
    context || "(no relevant excerpts were found for this question)",
  ].join("\n");
}

/** Removes Groq browser citation markers such as 【5†L12-L18】. */
export function cleanReply(text: string) {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    // 【2】 is an excerpt number written in full-width brackets: keep it as [2]. 【5†L12-L18】 (browser) is dropped.
    .replace(/【(\d{1,2})】/g, "[$1]")
    .replace(/【[^】]*】/g, "").replace(/[ \t]+\n/g, "\n").trim();
}

export async function createSession(userId: number, title?: string, knowledgeBaseId?: number) {
  if (knowledgeBaseId) await assertKb(userId, knowledgeBaseId);
  return prisma.chatSession.create({ data: { userId, title: title ?? "New chat", knowledgeBaseId } });
}

export async function listSessions(userId: number) {
  return prisma.chatSession.findMany({ where: { userId }, orderBy: { updatedAt: "desc" } });
}

export async function getOwnedSession(userId: number, sessionId: number) {
  const session = await prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
  if (!session) throw new AppError(404, "Chat session not found");
  return session;
}

async function assertKb(userId: number, id: number) {
  if (!(await canUseKb(userId, id))) throw new AppError(404, "Knowledge base not found");
}

export async function updateSession(userId: number, sessionId: number, data: { title?: string; knowledgeBaseId?: number | null }) {
  await getOwnedSession(userId, sessionId);
  if (data.knowledgeBaseId) await assertKb(userId, data.knowledgeBaseId);
  return prisma.chatSession.update({ where: { id: sessionId }, data });
}

export async function getMessages(userId: number, sessionId: number) {
  await getOwnedSession(userId, sessionId);
  return prisma.chatMessage.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
}

export async function deleteSession(userId: number, sessionId: number) {
  await getOwnedSession(userId, sessionId);
  await prisma.chatSession.delete({ where: { id: sessionId } });
  await deleteSessionFiles(sessionId);
}

interface Prepared {
  prompt: ChatMessage[];
  sources: Source[];
  useKb: boolean;
  useDocs: boolean;
  useVision: boolean;
  /** "used": results are in the prompt; "skip": no search needed; "failed": wanted but found nothing */
  web: "used" | "skip" | "failed";
  /** The language the reply must be in. */
  lang: ReplyLanguage;
  /** The user's question, and the source texts the answer must stick to (for the fact check). */
  question: string;
  evidence: string;
  /** Answer cache: the key to store this answer under (when it may be cached), or a stored answer to use. */
  cacheKey?: string;
  cached?: CachedAnswer;
  /** A news / recent-events question: show the web results even when the answer cites none. */
  news: boolean;
  /** The knowledge base searched for this answer (recorded on the message, for the knowledge base report) */
  kbId: number | null;
}

/**
 * Added to a question that comes with image(s). Without it, "who is he?" after a chat about Pushkar Singh Dhami
 * got "The person in the image is Pushkar Singh Dhami" for a photo of someone else: the model took "he" from the chat.
 */
const IMAGE_FOCUS_NOTE =
  "[About the attached image: answer about what THIS image shows. Words like he, she, they, this, it refer to the image, " +
  "not to anyone mentioned earlier in the chat; do not assume the image shows a person or thing talked about before. " +
  "Name a person only if the image itself makes it clear: a caption or name written in it, a name or number on clothing, " +
  "or a widely recognized public figure you are confident about. If you are not sure who it is, say that you cannot tell " +
  "for certain, and describe what is visible instead (clothing, team or logo, setting, text) — never guess a name from the earlier conversation.]";

const IMAGE_ONLY_PROMPT = "(The user sent image(s) without any text. Describe what the image shows and help with whatever it contains.)";
// Follow-up questions keep seeing the most recent images for this many messages.
const IMAGE_MEMORY = 6;

/** Saves the user message, retrieves KB context if any, and builds the prompt. */
/** noCache: neither use nor store the answer cache (quality tests must see fresh answers). */
interface SendOptions { noCache?: boolean }

async function prepare(
  userId: number, sessionId: number, content: string, images: string[] = [], documentIds: string[] = [], opts: SendOptions = {},
): Promise<Prepared> {
  const session = await getOwnedSession(userId, sessionId);
  await assertWithinLimit(userId); // before the question is saved or any AI call is made
  // Access to a restricted knowledge base can be removed after the chat was started.
  if (session.knowledgeBaseId && !(await canUseKb(userId, session.knowledgeBaseId)))
    throw new AppError(403, "You no longer have access to this chat's knowledge base. Pick another one or start a new chat.");
  if (images.length && !env.GROQ_VISION_MODEL) throw new AppError(400, "Image questions are not enabled on this server");

  const history = (
    await prisma.chatMessage.findMany({ where: { sessionId }, orderBy: { createdAt: "desc" }, take: HISTORY_LIMIT })
  ).reverse();

  // "wrong answer hai": like a 👎, the last answer is never served from the cache again.
  if (isComplaint(content)) {
    const lastAnswer = [...history].reverse().find((m) => m.role === "assistant");
    if (lastAnswer) forgetMessage(lastAnswer.id);
  }

  const attachments: Attachment[] = [...(await saveImages(sessionId, images)), ...(await resolveDocuments(sessionId, documentIds))];
  await prisma.chatMessage.create({
    data: { sessionId, role: "user", content, attachments: attachments.length ? JSON.stringify(attachments) : null },
  });

  if (history.length === 0 && (!session.title || session.title === "New chat")) {
    const firstDoc = attachments.find(isDocument);
    const title = content.trim() ? content.slice(0, 80) : firstDoc ? `📄 ${firstDoc.name}`.slice(0, 80) : "🖼️ Image";
    await prisma.chatSession.update({ where: { id: sessionId }, data: { title } });
  }

  // The user's language: from this message, or the previous one if this is image-only.
  const lastUserText = [...history].reverse().find((m) => m.role === "user" && m.content.trim())?.content ?? "";
  const langSource = content.trim() || lastUserText;
  const text =
    content.trim() ||
    (attachments.some(isImage) ? IMAGE_ONLY_PROMPT : "(The user attached file(s) without any text. Give a short, useful summary of what the files contain.)");

  let system = generalPrompt();
  let sources: Source[] = [];
  const kb = session.knowledgeBaseId ? await prisma.knowledgeBase.findUnique({ where: { id: session.knowledgeBaseId } }) : null;

  // Files attached anywhere in this chat stay available for follow-up questions.
  const historyAtts = history.flatMap((m) => parseAttachments(m.attachments));
  const docs = [...historyAtts, ...attachments].filter(isDocument);

  // Answer cache: a standalone question with no files/images in the chat.
  let answerKey: string | undefined;
  if (!opts.noCache && content.trim() && !historyAtts.length && !attachments.length && !isLive(content) && isStandalone(content, history.length > 0)) {
    const kbVersion = kb
      ? JSON.stringify(await prisma.document.aggregate({ where: { knowledgeBaseId: kb.id }, _count: true, _max: { updatedAt: true } }))
      : "";
    answerKey = cacheKey({ question: content, lang: detectLanguage(langSource), kbId: kb?.id ?? null, kbVersion, day: todayIso() });
    const hit = getAnswer(answerKey);
    if (hit) {
      console.log(`[cache] answer reused for "${content.slice(0, 60)}"`);
      return {
        prompt: [], sources: hit.sources, useKb: Boolean(kb), useDocs: false, useVision: false, web: "skip",
        lang: detectLanguage(langSource), question: content, evidence: "", cacheKey: answerKey, cached: hit, news: Boolean(hit.news),
        kbId: kb?.id ?? null,
      };
    }
  }

  // Calculator / date tool: runs alongside the searches below (only for questions with numbers).
  const computing = content.trim() && !attachments.some(isImage) ? compute(history, content) : Promise.resolve([]);

  let queries: string[] = [];
  let rewritten: string | null = null;
  if ((kb || docs.length) && content.trim()) {
    // Search with the original question plus an English standalone rewrite
    // (handles Hindi/Hinglish and follow-ups like "aur uska?").
    const lastUser = [...history].reverse().find((m) => m.role === "user");
    const original = content.length < 60 && lastUser ? `${lastUser.content}\n${content}` : content;
    rewritten = await rewriteQuery(history, content);
    queries = rewritten ? [original, rewritten] : [original];
  }

  const kbHits: SearchHit[] = kb && queries.length ? await retrieve(kb.id, queries) : [];
  const docHits: SearchHit[] = docs.length ? await retrieveFromDocuments(sessionId, docs, queries) : [];
  const built = buildContext([...kbHits, ...docHits]);
  sources = built.sources;
  const evidence: string[] = built.context ? [built.context] : [];

  if (kb) {
    system = ragPrompt(kb.name, built.context, rewritten);
  } else if (docs.length) {
    system = generalPrompt() + "\n" + docsSection([...new Set(docs.map((d) => d.name))], built.context);
  }

  // Build history; attach images only for the most recent image message (if recent enough).
  const all = [
    ...history.map((m) => ({ ...m, atts: parseAttachments(m.attachments).filter(isImage), docs: parseAttachments(m.attachments).filter(isDocument) })),
    { role: "user", content: text, atts: attachments.filter(isImage), docs: attachments.filter(isDocument) },
  ];
  let imageIdx = -1;
  for (let i = all.length - 1; i >= Math.max(0, all.length - IMAGE_MEMORY); i--) {
    if (all[i].role === "user" && all[i].atts.length) { imageIdx = i; break; }
  }

  const messages: ChatMessage[] = [];
  for (let i = 0; i < all.length; i++) {
    const m = all[i];
    const docNote = m.docs.length ? `[Attached file(s): ${m.docs.map((d) => d.name).join(", ")}]` : "";
    const body = i === all.length - 1 ? m.content : m.content.trim() || (m.atts.length ? IMAGE_ONLY_PROMPT : m.docs.length ? "(The user attached file(s) without text.)" : "");
    const withDocs = docNote ? `${body}\n${docNote}` : body;
    if (i === imageIdx) {
      const parts = await Promise.all(m.atts.map(async (a) => ({ type: "image_url" as const, image_url: { url: await toDataUrl(sessionId, a) } })));
      messages.push({ role: "user", content: [{ type: "text", text: withDocs }, ...parts] });
    } else {
      const note = m.atts.length ? `${withDocs}\n[${m.atts.length} image(s) were attached to this message]` : withDocs;
      messages.push({ role: m.role as ChatMessage["role"], content: note });
    }
  }

  // Verified answers (people-confirmed) with a similar question.
  let verified: VerifiedMatch[] = [];
  if (content.trim() && !attachments.some(isImage)) {
    const prevUser = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
    const vq = [content, content.length < 40 && prevUser ? `${prevUser} ${content}` : "", rewritten ?? ""];
    verified = await findVerified(vq).catch((err) => {
      console.warn("[verified] lookup failed:", (err as Error).message);
      return [];
    });
  }

  // Plan a web search for general questions. Not with a knowledge base, images, or files sent
  // with this very message. With files attached earlier, the planner decides whether the
  // question is about them or about something else (e.g. a person's birthday).
  // The planner also skips the search when a verified answer already answers the question.
  let plan: SearchPlan | null = null;
  const docNames = [...new Set(docs.map((d) => d.name))];
  if (env.WEB_SEARCH && !kb && imageIdx < 0 && content.trim() && !attachments.some(isDocument)) {
    plan = await planSearch(history, content, verified, docNames);
  }

  let web: Prepared["web"] = "skip";
  if (plan?.search) {
    const results = await webSearch(plan.query, { news: plan.news });
    console.log(`[search] "${plan.query}"${plan.news ? " (news)" : ""}: ${results.length} results, ${results.filter((r) => r.pageText).length} pages read`);
    if (results.length) {
      if (docs.length) {
        // Keep the file excerpts too; web results are numbered after them.
        const offset = built.sources.length;
        system = generalPrompt(true) + "\n" + docsSection(docNames, built.context) + "\n" + webSection(plan.query, results, offset);
        sources = [...built.sources, ...toWebSources(results, offset)];
        evidence.push(formatResults(results, offset));
      } else {
        system = generalPrompt(true) + "\n" + webSection(plan.query, results);
        sources = toWebSources(results);
        evidence.push(formatResults(results));
      }
      web = "used";
    } else web = "failed";
  }
  if (verified.length) {
    system += "\n" + verifiedSection(verified);
    evidence.unshift(verified.map((v, i) => `[V${i + 1}] Q: ${v.question}\nA: ${v.answer}`).join("\n"));
    sources = [...toVerifiedSources(verified), ...sources];
  }

  const computed = await computing;
  if (computed.length) {
    system += "\n" + computeSection(computed);
    // Lets the fact check accept these numbers (only when there are sources to check against anyway).
    if (evidence.length) evidence.push(computeSection(computed));
  }

  // Repeat the language rule inside the latest user turn; models follow it more reliably there.
  const lang = detectLanguage(langSource);
  const tag = lang === "english" ? "Reply in English." : lang === "hindi" ? "Reply in Hindi (Devanagari)." : "Reply in Hinglish (Hindi written in English letters), like: 'Aapko saal mein 12 casual leave milti hain.' Not in English.";
  const last = messages[messages.length - 1];
  const focus = attachments.some(isImage) ? `\n\n${IMAGE_FOCUS_NOTE}` : "";
  if (typeof last.content === "string") last.content += `${focus}\n\n[${tag}]`;
  else (last.content.find((p) => p.type === "text") as { text: string }).text += `${focus}\n\n[${tag}]`;

  return {
    prompt: [
      { role: "system", content: system },
      ...messages,
      // Last in the prompt so it wins over the language of earlier messages.
      { role: "system", content: languageInstruction(lang) },
    ],
    sources,
    useKb: Boolean(kb),
    useDocs: docs.length > 0,
    useVision: imageIdx >= 0,
    web,
    news: Boolean(plan?.news),
    lang,
    question: content.trim() || text,
    evidence: evidence.join("\n\n"),
    cacheKey: imageIdx < 0 ? answerKey : undefined,
    kbId: kb?.id ?? null,
  };
}

/** Keep only the sources the answer actually cites ([1], [2]...). No citations = nothing was used. */
function citedSources(answer: string, sources: Source[]) {
  const cited = new Set([...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  return sources.filter((s) => cited.has(s.n));
}

async function saveAssistant(sessionId: number, content: string, sources: Source[], tokensUsed?: number, news = false, kbId: number | null = null) {
  let answer = cleanReply(content);
  let cited = citedSources(answer, sources.filter((s) => !s.verified));
  // Without document sources, "[1]"-style markers point at nothing: remove them.
  if (!cited.length) answer = answer.replace(/ ?\[\d{1,2}\](?!\()/g, "");
  // A news answer that cites none of the results: still show where it came from. (Other answers that cite
  // nothing did not use them: "where is Puducherry" answered from general knowledge, next to cricket news.)
  if (!cited.length && news) cited = sources.filter((s) => s.url).slice(0, 5);
  // An expired / old document the answer names without a [n] marker ("from the Leave Policy 2023 document"):
  // keep its source, so its warning is shown under the answer.
  const lower = answer.toLowerCase();
  for (const s of sources) {
    const base = s.fileName.replace(/\.[a-z0-9]{2,5}$/i, "").toLowerCase();
    if (s.warning && !s.url && base.length >= 4 && lower.includes(base) && !cited.some((c) => c.documentId === s.documentId)) cited.push(s);
  }
  // Verified answers the model used are marked [V1], [V2]...: keep those, then drop the markers.
  const usedVerified = new Set([...answer.matchAll(/\[V(\d+)\]/g)].map((m) => Number(m[1])));
  answer = answer.replace(/ ?\[V\d+\]/g, "");
  const used = [...sources.filter((s) => s.verified && usedVerified.has(s.n)), ...cited];
  const msg = await prisma.chatMessage.create({
    data: {
      sessionId,
      role: "assistant",
      content: answer,
      sources: used.length ? JSON.stringify(used) : null,
      tokensUsed,
      knowledgeBaseId: kbId,
    },
  });
  await prisma.chatSession.update({ where: { id: sessionId }, data: { updatedAt: new Date() } });
  return msg;
}

// With a knowledge base attached, answers come from documents only (no web search, low temperature).
const chatOpts = (useKb: boolean, useVision: boolean, web: Prepared["web"] = "failed") => ({
  // Our own search results are already in the prompt (or no search is needed): skip Groq's
  // token-hungry browser_search. Only when our search found nothing does Groq search itself.
  ...(web !== "failed" ? { webSearch: false } : {}),
  // useKb here means "answer from documents" (knowledge base and/or attached files)
  ...(useKb ? { webSearch: false, temperature: 0.1 } : {}),
  // Image questions go to the vision model (no web search, no text-only fallback).
  ...(useVision ? { model: env.GROQ_VISION_MODEL, webSearch: false, noFallback: true } : {}),
});

const EMPTY_REPLY = "Sorry, I couldn't generate an answer this time. Please try again.";

/** Models occasionally return an empty answer; retry once before giving up. */
async function chatWithRetry(prompt: ChatMessage[], useKb: boolean, useVision: boolean, web?: Prepared["web"]) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await groqProvider.chat(prompt, chatOpts(useKb, useVision, web));
    if (cleanReply(reply.content)) return reply;
    console.warn(`[chat] empty reply from ${reply.model}, attempt ${attempt + 1}`);
  }
  return { content: EMPTY_REPLY, usage: undefined, model: "" };
}

const UNCITED_NOTE = [
  "Your answer above cites no excerpt, so it was not taken from the knowledge base. Write it again using ONLY the numbered excerpts:",
  "take every number, price, date and duration exactly as an excerpt states it, and cite the excerpt like [1] after each sentence.",
  "If the excerpts do not contain the answer, say that it is not in the knowledge base. Same language as before.",
].join(" ");

/** The same prompt with a firmer language rule, for when a reply came back in the wrong language. */
function withLanguageNote(prompt: ChatMessage[], lang: ReplyLanguage): ChatMessage[] {
  return [...prompt, { role: "system", content: retryLanguageNote(lang) }];
}

/**
 * Fact check (see ai/fact-check). Returns a corrected answer, or null to keep the answer as it is
 * (nothing to check, check passed, or the check/rewrite failed).
 */
async function checkFacts(p: Prepared, answer: string): Promise<string | null> {
  if (!needsFactCheck(answer, p.evidence)) return null;
  // A knowledge-base answer with numbers but no [n] citation came from the model's memory,
  // not from the excerpts (e.g. "8 weeks" when the page says 5-6 weeks): ask once more.
  if (p.useKb && p.sources.some((s) => !s.verified) && !/\[\d{1,2}\]|\[V\d+\]/.test(answer)) {
    console.warn("[chat] knowledge-base answer cites nothing; asking again from the excerpts");
    const prompt: ChatMessage[] = [...p.prompt, { role: "assistant", content: cleanReply(answer) }, { role: "system", content: UNCITED_NOTE }];
    const again = await chatWithRetry(prompt, true, p.useVision, p.web).catch(() => null);
    if (again && cleanReply(again.content) && again.content !== EMPTY_REPLY && !wrongLanguage(p.lang, again.content)) answer = again.content;
    else return null;
    const result = await factCheck(p.question, cleanReply(answer), p.evidence);
    if (!result || result.ok) return answer;
    console.warn(`[fact-check] ${result.problems.length} problem(s) after re-asking: ${result.problems.join(" | ")}`);
    const fixPrompt: ChatMessage[] = [...p.prompt, { role: "assistant", content: cleanReply(answer) }, { role: "system", content: fixNote(result.problems) }];
    const fixed = await chatWithRetry(fixPrompt, true, p.useVision, p.web).catch(() => null);
    return fixed && cleanReply(fixed.content) && fixed.content !== EMPTY_REPLY && !wrongLanguage(p.lang, fixed.content) ? fixed.content : answer;
  }
  const t = Date.now();
  const result = await factCheck(p.question, cleanReply(answer), p.evidence);
  if (!result || result.ok) {
    if (result) console.log(`[fact-check] ok (${Date.now() - t} ms)`);
    return null;
  }
  console.warn(`[fact-check] ${result.problems.length} problem(s), rewriting: ${result.problems.join(" | ")}`);
  const prompt: ChatMessage[] = [...p.prompt, { role: "assistant", content: cleanReply(answer) }, { role: "system", content: fixNote(result.problems) }];
  const fixed = await chatWithRetry(prompt, p.useKb || p.useDocs, p.useVision, p.web).catch(() => null);
  if (!fixed || !cleanReply(fixed.content) || fixed.content === EMPTY_REPLY || wrongLanguage(p.lang, fixed.content)) return null;
  return fixed.content;
}

export async function sendMessage(
  userId: number, sessionId: number, content: string, images: string[] = [], documents: string[] = [], opts: SendOptions = {},
) {
  const p = await prepare(userId, sessionId, content, images, documents, opts);
  if (p.cached) return saveCached(sessionId, p);
  const { prompt, sources, useKb, useDocs, useVision, web, lang } = p;
  let reply = await chatWithRetry(prompt, useKb || useDocs, useVision, web);
  if (wrongLanguage(lang, reply.content)) {
    console.warn(`[chat] reply from ${reply.model} was not in ${lang}; asking again`);
    const again = await chatWithRetry(withLanguageNote(prompt, lang), useKb || useDocs, useVision, web).catch(() => null);
    if (again && !wrongLanguage(lang, again.content)) reply = again;
  }
  const fixed = await checkFacts(p, reply.content);
  const final = fixed ?? reply.content;
  const msg = await saveAssistant(sessionId, final, sources, reply.usage?.total_tokens, p.news, p.kbId);
  remember(p, msg.id, final);
  return msg;
}

/** Saves a cached answer as this chat's reply. */
async function saveCached(sessionId: number, p: Prepared) {
  const msg = await saveAssistant(sessionId, p.cached!.content, p.cached!.sources, undefined, p.cached!.news, p.kbId);
  linkMessage(msg.id, p.cacheKey!);
  return msg;
}

/** Stores a finished answer in the answer cache, when the question allows it. */
function remember(p: Prepared, messageId: number, content: string) {
  if (!p.cacheKey || content === EMPTY_REPLY) return;
  putAnswer(p.cacheKey, messageId, { content, sources: p.sources, news: p.news }, p.web !== "skip");
}

/** Besides text deltas, the stream can send a status line or a corrected answer. */
export type StreamEvent = { status: string } | { replace: string };

/** Characters to hold back before streaming, enough to tell the reply's language. */
const LANG_CHECK_CHARS = 160;

export async function* streamMessage(
  userId: number,
  sessionId: number,
  content: string,
  images: string[] = [],
  documents: string[] = [],
): AsyncGenerator<string | StreamEvent, Awaited<ReturnType<typeof saveAssistant>>> {
  const p = await prepare(userId, sessionId, content, images, documents);
  if (p.cached) {
    yield cleanReply(p.cached.content);
    return saveCached(sessionId, p);
  }
  const { prompt, sources, useKb, useDocs, useVision, web, lang } = p;
  const fromDocs = useKb || useDocs;
  let full = "";
  // Hold back the start of the reply until its language can be checked.
  let checked = false;
  let wrong = false;
  for await (const delta of groqProvider.chatStream(prompt, chatOpts(fromDocs, useVision, web))) {
    full += delta;
    if (checked) { yield delta; continue; }
    if (full.length < LANG_CHECK_CHARS) continue;
    checked = true;
    if (wrongLanguage(lang, full)) { wrong = true; break; }
    yield full;
  }
  if (!checked && !wrong) {
    // Short reply: check it whole.
    if (cleanReply(full) && wrongLanguage(lang, full)) wrong = true;
    else if (full) yield full;
  }
  if (wrong) {
    console.warn(`[chat] streamed reply was not in ${lang}; asking again`);
    const again = await chatWithRetry(withLanguageNote(prompt, lang), fromDocs, useVision, web).catch(() => null);
    // We stopped early, so `full` may be cut off: on failure ask once more without the note.
    full = again && cleanReply(again.content) ? again.content : (await chatWithRetry(prompt, fromDocs, useVision, web)).content;
    // Nothing has been sent yet, so this is the whole reply.
    yield full;
  } else if (!cleanReply(full)) {
    full = (await chatWithRetry(prompt, fromDocs, useVision, web)).content;
    yield full;
  }
  if (needsFactCheck(full, p.evidence)) {
    yield { status: "Checking the facts against the sources…" };
    const fixed = await checkFacts(p, full);
    if (fixed) {
      full = fixed;
      yield { replace: cleanReply(fixed) };
    }
  }
  const msg = await saveAssistant(sessionId, full, sources, undefined, p.news, p.kbId);
  remember(p, msg.id, full);
  return msg;
}
