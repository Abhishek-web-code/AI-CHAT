import { env } from "../config/env";
import { groqProvider, type ChatMessage } from "./providers/groq.provider";

/**
 * Self-check: a second, small model compares the specific facts in an answer (numbers, dates,
 * amounts, names) with the sources the answer was written from. Problems found -> the answer
 * is written again with that list. Only for answers that have sources and contain a number,
 * which is where wrong details ("4 June" instead of "5 June") come from.
 */

export interface FactCheck {
  ok: boolean;
  problems: string[];
}

const MAX_EVIDENCE = 12_000; // characters (~3k tokens): keeps the check cheap
const MAX_ANSWER = 4_000;

/** Whether an answer is worth checking. */
export function needsFactCheck(answer: string, evidence: string) {
  return env.FACT_CHECK && evidence.trim().length > 0 && /\d/.test(answer.replace(/\[\d{1,2}\]|\[V\d+\]/g, ""));
}

function parse(text: string): FactCheck | null {
  const json = text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) return null;
  try {
    const v = JSON.parse(json) as { ok?: unknown; problems?: unknown };
    const problems = Array.isArray(v.problems) ? v.problems.map(String).map((p) => p.trim()).filter(Boolean).slice(0, 6) : [];
    if (typeof v.ok !== "boolean") return null;
    return { ok: v.ok || problems.length === 0, problems };
  } catch {
    return null;
  }
}

/** Returns null when the check could not run (then the answer is kept as it is). */
export async function factCheck(question: string, answer: string, evidence: string): Promise<FactCheck | null> {
  const prompt: ChatMessage[] = [
    {
      role: "system",
      content: [
        "You are a strict fact checker. You get SOURCES, a QUESTION and an ANSWER that was written from those sources.",
        "Check every specific detail in the ANSWER: numbers, dates, days, amounts, percentages, names, places, scores and results.",
        "A detail is a problem only if the SOURCES contradict it, or if it is a specific detail about the question that is not in the SOURCES at all.",
        "Not problems: general explanations, advice, wording, rounding (e.g. 'about 300'), unit conversions, today's date, or simple arithmetic done correctly on numbers from the sources.",
        "The ANSWER may be in Hindi or Hinglish while the SOURCES are in English: compare the meaning.",
        'Reply with JSON only. If everything is supported: {"ok": true}. Otherwise: {"ok": false, "problems": ["The answer says X, but the sources say Y"]}.',
      ].join("\n"),
    },
    {
      role: "user",
      content: `SOURCES:\n${evidence.slice(0, MAX_EVIDENCE)}\n\nQUESTION: ${question}\n\nANSWER:\n${answer.slice(0, MAX_ANSWER)}`,
    },
  ];
  try {
    const r = await groqProvider.chat(prompt, { model: env.QUERY_REWRITE_MODEL || undefined, task: "helper", webSearch: false, temperature: 0, maxTokens: 700 });
    const result = parse(r.content);
    if (!result) console.warn("[fact-check] could not read the checker's reply");
    return result;
  } catch (err) {
    console.warn("[fact-check] skipped:", (err as Error).message);
    return null;
  }
}

/** System note for writing the answer again after a failed check. */
export function fixNote(problems: string[]) {
  return [
    "A fact check of your previous draft found these problems:",
    ...problems.map((p) => `- ${p}`),
    "Write the answer again. Use only details that are in the sources/verified answers above; where they do not give a detail, say you could not confirm it instead of guessing. Cite sources the same way as before (like [2] or [V1]). Do not mention the fact check.",
  ].join("\n");
}
