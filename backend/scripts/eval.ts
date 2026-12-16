/**
 * Measures how good the bot is, so changes (model, prompt, search) can be compared.
 *
 *   npm run eval                 both tests
 *   npm run eval -- retrieval    knowledge-base search only (cheap: one small AI call per question)
 *   npm run eval -- answers      whole-bot answers (about 3 AI calls per question)
 *   npm run eval -- answers --only kb-casual,math-percent
 *   npm run eval -- answers --delay 8   seconds between questions (default 6: Groq free tier allows ~10 requests/minute)
 *
 * The free Groq tier also has a daily limit per model (e.g. 100 requests/day for gpt-oss-20b);
 * a full answer run uses about 60-80 requests. Questions stopped by a rate limit count as SKIP.
 *
 * Test cases: evals/retrieval.json and evals/answers.json. Results: evals/results/<time>.json
 * The answer test runs in temporary chats of the first admin, which are deleted afterwards.
 */
import fs from "fs";
import path from "path";
import { prisma } from "../src/lib/prisma";
import { env } from "../src/config/env";
import { retrieve } from "../src/ai/rag/retriever";
import { rewriteQuery } from "../src/ai/rag/query-rewriter";
import { dbCases, fileCases, has, runCase, why, type CaseResult } from "../src/modules/quality/answer-eval";

const ROOT = path.resolve(__dirname, "..", "evals");
const args = process.argv.slice(2);
const mode = args.find((a) => a === "retrieval" || a === "answers") ?? "all";
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const delayMs = (args.includes("--delay") ? Number(args[args.indexOf("--delay") + 1]) : 6) * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const read = <T>(file: string): T => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0) + "%";

async function kbId(name: string) {
  const kb = await prisma.knowledgeBase.findFirst({ where: { name } });
  if (!kb) throw new Error(`Knowledge base "${name}" not found`);
  return kb.id;
}

// ---------------- Retrieval ----------------
interface RetrievalFile { kb: string; cases: { q: string; expect: string[] }[] }

async function retrievalEval() {
  const file = read<RetrievalFile>("retrieval.json");
  const id = await kbId(file.kb);
  const rows = [];
  let hits = 0;
  let rr = 0;
  for (const c of file.cases) {
    const t = Date.now();
    // Same queries as the chat: the question plus an English standalone rewrite.
    const rewritten = await rewriteQuery([], c.q).catch(() => null);
    const found = await retrieve(id, rewritten ? [c.q, rewritten] : [c.q], env.RAG_TOP_K);
    const rank = found.findIndex((h) => c.expect.some((e) => has(h.content, e)));
    if (rank >= 0) { hits++; rr += 1 / (rank + 1); }
    rows.push({ q: c.q, rewritten, rank: rank >= 0 ? rank + 1 : null, ms: Date.now() - t });
    console.log(`${rank >= 0 ? "PASS" : "FAIL"} #${rank >= 0 ? rank + 1 : "-"}  ${c.q}`);
  }
  const summary = { cases: file.cases.length, found: hits, hitRate: pct(hits, file.cases.length), mrr: Number((rr / file.cases.length).toFixed(3)), topK: env.RAG_TOP_K };
  console.log(`\nRetrieval: ${hits}/${file.cases.length} found in top ${env.RAG_TOP_K} (${summary.hitRate}), MRR ${summary.mrr}\n`);
  return { summary, rows };
}

// ---------------- Answers ----------------
async function answersEval() {
  const all = [...fileCases(), ...(await dbCases())];
  const cases = only ? all.filter((c) => only.includes(c.id)) : all;
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN", isActive: true }, orderBy: { id: "asc" } });
  if (!admin) throw new Error("No admin user to run the test with");
  const rows: CaseResult[] = [];
  for (const [i, c] of cases.entries()) {
    if (i > 0) await sleep(delayMs);
    const r = await runCase(c, admin.id);
    rows.push(r);
    console.log(`${r.ok ? "PASS" : r.skipped ? "SKIP" : "FAIL"}  ${c.id.padEnd(24)} ${String(r.ms).padStart(6)} ms  ${r.ok ? "" : why(r)}`);
    if (!r.ok && r.answer) console.log(`      ↳ ${r.answer.slice(0, 220).replace(/\s+/g, " ")}`);
  }
  const passed = rows.filter((r) => r.ok).length;
  const skipped = rows.filter((r) => r.skipped).length;
  const counted = cases.length - skipped;
  const summary = { cases: cases.length, skipped, passed, accuracy: pct(passed, counted), avgMs: Math.round(rows.reduce((n, r) => n + r.ms, 0) / Math.max(1, rows.length)) };
  console.log(`\nAnswers: ${passed}/${counted} passed (${summary.accuracy}), average ${summary.avgMs} ms${skipped ? `; ${skipped} skipped (rate limit): run them later with --only` : ""}\n`);
  return { summary, rows };
}

(async () => {
  const out: Record<string, unknown> = { at: new Date().toISOString(), model: env.GROQ_MODEL };
  try {
    if (mode !== "answers") out.retrieval = await retrievalEval();
    if (mode !== "retrieval") out.answers = await answersEval();
    const dir = path.join(ROOT, "results");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, new Date().toISOString().replace(/[:.]/g, "-") + `-${mode}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 2));
    console.log("Saved", path.relative(process.cwd(), file));
  } finally {
    await prisma.$disconnect();
  }
  process.exit(0); // the embedding model keeps worker threads alive
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
