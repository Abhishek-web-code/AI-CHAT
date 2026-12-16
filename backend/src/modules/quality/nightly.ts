import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { AppError } from "../../middlewares/error.middleware";
import { groqProvider } from "../../ai/providers/groq.provider";
import { dbCases, fileCases, runCase, why, type CaseResult } from "./answer-eval";

/**
 * Quality check: asks part of the test set and records how many answers were right.
 * Runs every night at AUTO_EVAL_HOUR (IST) and when an admin presses "Run now".
 *
 * The whole set needs ~150 AI requests, more than a free quota can spare each day, so each run takes the next
 * AUTO_EVAL_CASES questions of evals/answers.json (all of them every few nights) plus up to 10 cases added from
 * wrong answers. It does not start, and stops early, when the main model is low on requests.
 */

const MAX_DB_CASES = 10;
const DELAY_MS = 8000; // Groq free tier: ~10 requests a minute, and a question makes up to 3
let running = false;
let timer: NodeJS.Timeout | null = null;

const IST_OFFSET_MS = 5.5 * 3_600_000;

/** Milliseconds until the next AUTO_EVAL_HOUR:00 in India. */
function msUntilNextRun(now = Date.now()) {
  const ist = new Date(now + IST_OFFSET_MS);
  const next = new Date(ist);
  next.setUTCHours(env.AUTO_EVAL_HOUR, 0, 0, 0);
  if (next <= ist) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - ist.getTime();
}

/** Requests the main model has left today (null = not known yet; 0 while it is rate-limited). */
function mainModelLeft(): number | null {
  const s = groqProvider.status();
  if (s.rateLimited.some((r) => r.name === env.GROQ_MODEL)) return 0;
  return s.quota?.find((m) => m.model === env.GROQ_MODEL)?.requestsLeftToday ?? null;
}

/** After a restart the quota is unknown until a request is made: one tiny request tells it. */
async function learnQuota() {
  if (mainModelLeft() !== null || !env.GROQ_API_KEY) return;
  await groqProvider.chat([{ role: "user", content: "Reply: ok" }], { maxTokens: 8, noFallback: true, webSearch: false }).catch(() => undefined);
}

/** Enough requests left for the users? Keeps HELPER_RESERVE plus a margin for the day. */
function quotaTooLow(cases: number) {
  const left = mainModelLeft();
  return left !== null && left < cases + env.HELPER_RESERVE + 10 ? left : null;
}

export function qualityRunning() {
  return running;
}

/** Starts a run in the background. Throws 409 when one is already running. */
export async function startQualityRun(trigger: "nightly" | "manual") {
  if (running) throw new AppError(409, "A quality check is already running");
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN", isActive: true }, orderBy: { id: "asc" } });
  if (!admin) throw new AppError(400, "No active admin to run the test with");

  const all = fileCases();
  const last = await prisma.evalRun.findFirst({ where: { status: { in: ["done", "running", "error"] } }, orderBy: { id: "desc" } });
  const offset = last ? (last.offset + last.total) % all.length : 0;
  const count = Math.min(env.AUTO_EVAL_CASES, all.length);
  const part = Array.from({ length: count }, (_, i) => all[(offset + i) % all.length]);
  const cases = [...part, ...(await dbCases()).slice(-MAX_DB_CASES)];

  await learnQuota();
  const low = quotaTooLow(cases.length);
  if (low !== null) {
    const row = await prisma.evalRun.create({
      data: { trigger, status: "skipped", offset, note: `Skipped: the main model has only ${low} requests left today, kept for users.`, finishedAt: new Date() },
    });
    console.log(`[quality] ${row.note}`);
    return row;
  }

  const run = await prisma.evalRun.create({ data: { trigger, status: "running", offset, total: count } });
  running = true;
  console.log(`[quality] run #${run.id} (${trigger}): ${cases.length} questions`);
  void (async () => {
    const rows: CaseResult[] = [];
    let note: string | null = null;
    try {
      for (const [i, c] of cases.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, DELAY_MS));
        const left = quotaTooLow(cases.length - i);
        if (left !== null) { note = `Stopped early: the main model has only ${left} requests left today.`; break; }
        rows.push(await runCase(c, admin.id));
        if (rows.slice(-2).length === 2 && rows.slice(-2).every((r) => r.skipped)) { note = "Stopped early: AI rate limit."; break; }
      }
      const skipped = rows.filter((r) => r.skipped).length;
      const passed = rows.filter((r) => r.ok).length;
      const counted = rows.length - skipped;
      await prisma.evalRun.update({
        where: { id: run.id },
        data: {
          status: "done", note, passed, skipped, total: rows.filter((r) => !r.id.startsWith("db-")).length,
          accuracy: counted ? Math.round((passed / counted) * 100) : null,
          results: JSON.stringify(rows.map((r) => ({ id: r.id, q: r.q, ok: r.ok, skipped: r.skipped, why: r.ok ? "" : why(r), answer: r.answer.slice(0, 600) }))),
          finishedAt: new Date(),
        },
      });
      console.log(`[quality] run #${run.id}: ${passed}/${counted} passed${note ? ` (${note})` : ""}`);
    } catch (err) {
      console.error("[quality] run failed:", err);
      await prisma.evalRun.update({ where: { id: run.id }, data: { status: "error", note: (err as Error).message.slice(0, 500), finishedAt: new Date() } }).catch(() => undefined);
    } finally {
      running = false;
    }
  })();
  return run;
}

/** The latest runs, newest first (results parsed). */
export async function qualityRuns(take = 10) {
  const rows = await prisma.evalRun.findMany({ orderBy: { id: "desc" }, take });
  return {
    running,
    enabled: env.AUTO_EVAL,
    nextRunAt: env.AUTO_EVAL ? new Date(Date.now() + msUntilNextRun()).toISOString() : null,
    casesPerRun: env.AUTO_EVAL_CASES,
    setSize: fileCases().length + (await prisma.evalCase.count()),
    runs: rows.map((r) => ({ ...r, results: r.results ? (JSON.parse(r.results) as unknown[]) : [] })),
  };
}

/** Nightly schedule (and marks runs that were cut off by a restart). */
export async function startQualitySchedule() {
  await prisma.evalRun.updateMany({ where: { status: "running" }, data: { status: "error", note: "Interrupted: the server restarted.", finishedAt: new Date() } });
  if (!env.AUTO_EVAL) return;
  const plan = () => {
    timer = setTimeout(async () => {
      await startQualityRun("nightly").catch((err) => console.warn("[quality] nightly run not started:", (err as Error).message));
      plan();
    }, msUntilNextRun());
    timer.unref();
  };
  plan();
  console.log(`[quality] nightly check at ${String(env.AUTO_EVAL_HOUR).padStart(2, "0")}:00 IST (${env.AUTO_EVAL_CASES} questions)`);
}
