import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import { toId } from "../../utils/id";
import { likedAnswers, verifyLiked } from "../verified/verified.service";
import { stats } from "./admin.service";
import { addEvalCase, deleteEvalCase, listEvalCases } from "./eval-cases";
import { qualityRuns, startQualityRun } from "../quality/nightly";

const router = Router();

router.use(requireAuth, requireRole("ADMIN"));

/** Dashboard numbers: users, questions, feedback, verified answers, logins, AI status, last 14 days. */
router.get("/stats", async (_req, res) => {
  res.json({ success: true, data: await stats() });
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

/** Quality checks: the latest runs (accuracy, failed questions), the next nightly run. */
router.get("/quality", async (_req, res) => {
  res.json({ success: true, data: await qualityRuns() });
});
/** Start a quality check now (in the background; 409 if one is running). */
router.post("/quality/run", async (_req, res) => {
  res.status(202).json({ success: true, data: await startQualityRun("manual") });
});

export default router;
