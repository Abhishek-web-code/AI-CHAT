/**
 * Training data for fine-tuning (step 1 of training an own model).
 *
 * Collects question -> answer pairs people confirmed: active verified answers, answers
 * marked 👍 and knowledge-base FAQs. Exports them as JSONL in the chat format that
 * Unsloth, Axolotl, OpenAI and Gemini fine-tuning read:
 *   {"messages":[{"role":"system",...},{"role":"user",...},{"role":"assistant",...}]}
 *
 * Left out on purpose (counted as skipped, so the admin sees why):
 *  - 👍 answers to follow-up questions ("who is he?"): alone they teach nonsense.
 *    Verifying them in the 👍 tab turns them into stand-alone questions first.
 *  - live questions (scores, weather, share prices): stale the next day.
 *  - very short or very long answers, and repeats.
 * FAQs of restricted knowledge bases are only included when asked for: a trained model
 * answers everyone, so their content would reach people without access.
 */
import crypto from "crypto";
import { prisma } from "../../lib/prisma";
import { isLive, isStandalone, normalizeQuestion } from "../chatbot/answer-cache";

export type Source = "verified" | "liked" | "faq";
export type Part = "all" | "train" | "test";

export interface ExportOptions {
  sources: Source[];
  /** knowledge bases whose FAQs to include; undefined = every one that is not restricted */
  kbIds?: number[];
  system?: string;
  /** "train" = about 90%, "test" = the other 10% (same split every time) */
  part: Part;
}

interface Pair {
  question: string;
  answer: string;
  source: Source;
}

const MAX_ANSWER = 6000;
const TEST_SHARE = 10; // percent

// [1], [12], [V 2] citations point at search results the trained model will not have.
const clean = (text: string) =>
  text
    .replace(/ ?\[(?:V ?)?\d{1,2}\](?!\()/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();

/** Same question always lands in the same part, so train and test never overlap. */
const inTest = (question: string) => crypto.createHash("sha1").update(normalizeQuestion(question)).digest()[0] % 100 < TEST_SHARE;

async function verifiedPairs(): Promise<Pair[]> {
  const rows = await prisma.verifiedAnswer.findMany({
    where: { status: "active", answer: { not: "" } },
    select: { question: true, answer: true },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => ({ question: r.question, answer: r.answer, source: "verified" as const }));
}

async function likedPairs(skipped: Record<string, number>): Promise<Pair[]> {
  const verified = await prisma.verifiedAnswer.findMany({ where: { messageId: { not: null } }, select: { messageId: true } });
  const done = new Set(verified.map((v) => v.messageId!));
  const liked = await prisma.chatMessage.findMany({
    where: { role: "assistant", feedback: "up" },
    select: { id: true, sessionId: true, content: true, createdAt: true },
    orderBy: { id: "asc" },
  });
  const out: Pair[] = [];
  for (const m of liked) {
    if (done.has(m.id)) continue; // already a verified answer (exported from there)
    const asked = await prisma.chatMessage.findFirst({
      where: { sessionId: m.sessionId, role: "user", createdAt: { lte: m.createdAt } },
      orderBy: { createdAt: "desc" },
      select: { content: true, createdAt: true },
    });
    const question = asked?.content.trim();
    if (!question) {
      skipped.imageOnly = (skipped.imageOnly || 0) + 1;
      continue;
    }
    const earlier = await prisma.chatMessage.count({ where: { sessionId: m.sessionId, createdAt: { lt: asked!.createdAt } } });
    if (!isStandalone(question, earlier > 0)) {
      skipped.followUp = (skipped.followUp || 0) + 1;
      continue;
    }
    if (isLive(question)) {
      skipped.live = (skipped.live || 0) + 1;
      continue;
    }
    out.push({ question, answer: m.content, source: "liked" });
  }
  return out;
}

async function faqPairs(kbIds?: number[]): Promise<Pair[]> {
  const rows = await prisma.kbFaq.findMany({
    where: kbIds ? { knowledgeBaseId: { in: kbIds } } : { knowledgeBase: { visibility: { not: "restricted" } } },
    select: { question: true, answer: true },
    orderBy: { id: "asc" },
  });
  return rows.map((r) => ({ question: r.question, answer: r.answer, source: "faq" as const }));
}

/** Pairs for the chosen sources, cleaned, without repeats. Verified answers win over 👍 and FAQs. */
async function collect(opts: ExportOptions) {
  const skipped: Record<string, number> = {};
  const lists: Pair[][] = [];
  if (opts.sources.includes("verified")) lists.push(await verifiedPairs());
  if (opts.sources.includes("faq")) lists.push(await faqPairs(opts.kbIds));
  if (opts.sources.includes("liked")) lists.push(await likedPairs(skipped));

  const seen = new Set<string>();
  const pairs: Pair[] = [];
  for (const p of lists.flat()) {
    const question = p.question.trim();
    const answer = clean(p.answer);
    if (question.length < 3 || answer.length < 2) {
      skipped.empty = (skipped.empty || 0) + 1;
      continue;
    }
    if (answer.length > MAX_ANSWER) {
      skipped.tooLong = (skipped.tooLong || 0) + 1;
      continue;
    }
    const key = normalizeQuestion(question);
    if (seen.has(key)) {
      skipped.repeat = (skipped.repeat || 0) + 1;
      continue;
    }
    seen.add(key);
    pairs.push({ question, answer, source: p.source });
  }
  const part = opts.part === "all" ? pairs : pairs.filter((p) => inTest(p.question) === (opts.part === "test"));
  return { pairs: part, skipped, testCount: pairs.filter((p) => inTest(p.question)).length, total: pairs.length };
}

function toLine(p: Pair, system?: string) {
  const messages = [
    ...(system?.trim() ? [{ role: "system", content: system.trim() }] : []),
    { role: "user", content: p.question },
    { role: "assistant", content: p.answer },
  ];
  return JSON.stringify({ messages });
}

/** What can be exported: counts per source and per knowledge base (for the admin page). */
export async function trainingSummary() {
  const skipped: Record<string, number> = {};
  const [verified, liked, kbs] = await Promise.all([
    prisma.verifiedAnswer.count({ where: { status: "active", answer: { not: "" } } }),
    likedPairs(skipped),
    prisma.knowledgeBase.findMany({
      select: { id: true, name: true, visibility: true, _count: { select: { faqs: true } } },
      orderBy: { name: "asc" },
    }),
  ]);
  return {
    verified,
    liked: liked.length,
    likedSkipped: skipped,
    knowledgeBases: kbs.map((k) => ({ id: k.id, name: k.name, restricted: k.visibility === "restricted", faqs: k._count.faqs })),
    // Rough guide for the admin: fine-tuning needs a few hundred good pairs to change much.
    recommended: 500,
  };
}

/** A few lines of the file and its counts, so the admin can look before downloading. */
export async function previewTrainingData(opts: ExportOptions) {
  const { pairs, skipped, testCount, total } = await collect(opts);
  const bySource = { verified: 0, liked: 0, faq: 0 };
  for (const p of pairs) bySource[p.source]++;
  return {
    count: pairs.length,
    total,
    testCount,
    bySource,
    skipped,
    examples: pairs.slice(0, 3).map((p) => toLine(p, opts.system)),
  };
}

/** The JSONL file: one training example per line. */
export async function exportTrainingData(opts: ExportOptions) {
  const { pairs } = await collect(opts);
  return { count: pairs.length, jsonl: pairs.map((p) => toLine(p, opts.system)).join("\n") + (pairs.length ? "\n" : "") };
}
