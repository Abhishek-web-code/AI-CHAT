import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import { toId } from "../../utils/id";
import { likedAnswers, verifyLiked } from "../verified/verified.service";
import { stats } from "./admin.service";
import { addEvalCase, deleteEvalCase, listEvalCases } from "./eval-cases";
import { qualityRuns, startQualityRun } from "../quality/nightly";
import { dismiss, emailEnabled, listRequests, makeLink } from "../auth/password-reset";
import { exportTrainingData, previewTrainingData, trainingSummary } from "../training/training-data";
import { AppError } from "../../middlewares/error.middleware";

const router = Router();

router.use(requireAuth, requireRole("ADMIN"));

/** Dashboard numbers: users, questions, feedback, verified answers, logins, AI status, last 14 days. */
router.get("/stats", async (_req, res) => {
  res.json({ success: true, data: await stats() });
});

/** "Forgot password" requests waiting for an admin (when e-mail is not set up), and links made but not used yet. */
router.get("/password-resets", async (_req, res) => {
  res.json({ success: true, data: { email: emailEnabled(), requests: await listRequests() } });
});

/** Makes the one-time link (24 hours) for a request; the admin gives it to the user. */
router.post("/password-resets/:id/link", async (req, res) => {
  res.json({ success: true, data: await makeLink(toId(req.params.id, "request id"), `${req.protocol}://${req.get("host")}`) });
});

router.post("/password-resets/:id/dismiss", async (req, res) => {
  await dismiss(toId(req.params.id, "request id"));
  res.status(204).end();
});

/** Answers users marked 👍 that are not verified yet. */
router.get("/liked-answers", async (req, res) => {
  res.json({ success: true, data: await likedAnswers(Number(req.query.take) || 50) });
});

const verifySchema = z.object({
  question: z.string().trim().min(3).max(2000).optional(),
  answer: z.string().trim().min(1).max(8000).optional(),
});

/** Make a 👍 answer a verified answer (optionally with an edited question/answer). */
router.post("/liked-answers/:messageId/verify", validateBody(verifySchema), async (req, res) => {
  const row = await verifyLiked(req.user!.id, toId(req.params.messageId, "message id"), req.body);
  res.status(201).json({ success: true, data: row });
});

const evalCaseSchema = z.object({
  question: z.string().trim().min(3).max(2000),
  // Words the right answer must contain: groups separated by ";", alternatives by "|" ("Bhishma; Vyasa|Vyas")
  expect: z.string().trim().min(1).max(1000),
  messageId: z.number().int().positive().optional(),
});

/** Test cases made from wrong answers (run by `npm run eval -- answers`). */
router.get("/eval-cases", async (_req, res) => {
  res.json({ success: true, data: await listEvalCases() });
});
router.post("/eval-cases", validateBody(evalCaseSchema), async (req, res) => {
  res.status(201).json({ success: true, data: await addEvalCase(req.user!.id, req.body) });
});
router.delete("/eval-cases/:id", async (req, res) => {
  await deleteEvalCase(toId(req.params.id, "test case id"));
  res.status(204).end();
});

// ---- Training data (fine-tuning) ----
const trainingQuery = z.object({
  // comma-separated: verified,liked,faq
  sources: z
    .string()
    .default("verified,liked,faq")
    .transform((s) => [...new Set(s.split(",").map((x) => x.trim()))])
    .pipe(z.array(z.enum(["verified", "liked", "faq"])).min(1, "Choose at least one source")),
  // comma-separated knowledge base ids for FAQs; missing = every knowledge base that is not restricted
  kb: z
    .string()
    .optional()
    .transform((s) => (s === undefined ? undefined : s.split(",").filter(Boolean).map(Number)))
    .pipe(z.array(z.number().int().positive()).optional()),
  system: z.string().max(2000).optional(),
  part: z.enum(["all", "train", "test"]).default("all"),
});
const trainingOptions = (query: unknown) => {
  const q = trainingQuery.safeParse(query);
  if (!q.success) throw new AppError(400, q.error.issues.map((i) => i.message).join(", "));
  return { sources: q.data.sources, kbIds: q.data.kb, system: q.data.system, part: q.data.part };
};

/** What can go into a training file: counts per source and knowledge base. */
router.get("/training-data", async (_req, res) => {
  res.json({ success: true, data: await trainingSummary() });
});
/** Counts and the first lines of the file for the chosen options. */
router.get("/training-data/preview", async (req, res) => {
  res.json({ success: true, data: await previewTrainingData(trainingOptions(req.query)) });
});
/** The JSONL file (download). */
router.get("/training-data/export", async (req, res) => {
  const opts = trainingOptions(req.query);
  const { count, jsonl } = await exportTrainingData(opts);
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="training-${opts.part}-${day}.jsonl"`);
  res.setHeader("X-Example-Count", String(count));
  res.send(jsonl);
});

/** Quality checks: the latest runs (accuracy, failed questions), the next nightly run. */
router.get("/quality", async (_req, res) => {
  res.json({ success: true, data: await qualityRuns() });
});
/** Start a quality check now (in the background; 409 if one is running). */
router.post("/quality/run", async (_req, res) => {
  res.status(202).json({ success: true, data: await startQualityRun("manual") });
});

export default router;
