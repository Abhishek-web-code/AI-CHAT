import fs from "fs";
import path from "path";
import { prisma } from "../../lib/prisma";
import { detectLanguage, type ReplyLanguage } from "../../utils/language";
import * as chat from "../chatbot/chatbot.service";

/**
 * Whole-bot answer test, shared by `npm run eval -- answers` and the nightly quality check.
 * A case passes when the reply contains one string of EVERY group in `expect` and is in `lang`.
 * Cases: evals/answers.json plus the ones admins added from wrong answers (eval_cases table).
 */

export interface AnswerCase { id: string; q: string; kb?: string; expect: string[][]; lang?: ReplyLanguage }
export interface CaseResult {
  id: string; q: string; ok: boolean; skipped: boolean; missing: string[];
  lang: ReplyLanguage | null; gotLang: ReplyLanguage | null; error: string | null; ms: number; answer: string;
}

export const EVALS_DIR = path.resolve(__dirname, "..", "..", "..", "evals");

// Accents removed ("Vyāsa" -> "vyasa"), Devanagari kept.
const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").normalize("NFC").toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ");
export const has = (text: string, needle: string) => norm(text).includes(norm(needle));
export const isRateLimit = (msg: string | null) => Boolean(msg && /\b429\b|rate limit/i.test(msg));

function todayVariants() {
  const d = new Date();
  const ist = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString("en-IN", { ...o, timeZone: "Asia/Kolkata" });
  const day = ist({ day: "numeric" });
  const month = ist({ month: "long" });
  const year = ist({ year: "numeric" });
  return [`${day} ${month} ${year}`, `${month} ${day}, ${year}`, `${day} ${month.slice(0, 3)} ${year}`, `${month} ${day} ${year}`, ist({ day: "2-digit", month: "2-digit", year: "numeric" })];
}

export function fileCases(): AnswerCase[] {
  return (JSON.parse(fs.readFileSync(path.join(EVALS_DIR, "answers.json"), "utf8")) as { cases: AnswerCase[] }).cases;
}

/** Cases admins added from wrong answers (Admin → Verified answers → "Add to test set"). */
export async function dbCases(): Promise<AnswerCase[]> {
  return (await prisma.evalCase.findMany({ orderBy: { id: "asc" } })).map((c) => ({
    id: `db-${c.id}`, q: c.question, expect: JSON.parse(c.expect) as string[][], ...(c.lang ? { lang: c.lang as ReplyLanguage } : {}),
  }));
}

const kbIds = new Map<string, number>();
async function kbId(name: string) {
  if (!kbIds.has(name)) {
    const kb = await prisma.knowledgeBase.findFirst({ where: { name } });
    if (!kb) throw new Error(`Knowledge base "${name}" not found`);
    kbIds.set(name, kb.id);
  }
  return kbIds.get(name)!;
}

/** Asks one question in a temporary chat of `adminId` (deleted afterwards), without the answer cache, and checks the reply. */
export async function runCase(c: AnswerCase, adminId: number): Promise<CaseResult> {
  const t = Date.now();
  let answer = "";
  let error: string | null = null;
  try {
    const session = await chat.createSession(adminId, `[eval] ${c.id}`, c.kb ? await kbId(c.kb) : undefined);
    try {
      const msg = (await chat.sendMessage(adminId, session.id, c.q, [], [], { noCache: true })) as { content?: string };
      answer = msg.content ?? "";
    } finally {
      await chat.deleteSession(adminId, session.id).catch(() => undefined);
    }
  } catch (e) {
    error = (e as Error).message;
  }
  const groups = c.expect.map((g) => g.flatMap((s) => (s === "{today}" ? todayVariants() : [s])));
  const missing = groups.filter((g) => !g.some((s) => has(answer, s))).map((g) => g.join(" | "));
  const gotLang = answer ? detectLanguage(answer) : null;
  const langOk = !c.lang || gotLang === c.lang;
  return {
    id: c.id, q: c.q, ok: !error && !missing.length && langOk, skipped: isRateLimit(error), missing,
    lang: c.lang ?? null, gotLang, error, ms: Date.now() - t, answer,
  };
}

/** One line for a log: why a case failed. */
export function why(r: CaseResult) {
  if (r.skipped) return "AI rate limit, not counted";
  if (r.error) return `error: ${r.error.slice(0, 200)}`;
  return [r.missing.length ? `missing ${r.missing.join(" & ")}` : "", !r.lang || r.gotLang === r.lang ? "" : `language ${r.gotLang}, wanted ${r.lang}`].filter(Boolean).join("; ");
}
