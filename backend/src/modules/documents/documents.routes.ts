import { Router } from "express";
import { toId } from "../../utils/id";
import { z } from "zod";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import * as kb from "../knowledge-base/knowledge-base.service";

const router = Router();
router.use(requireAuth);

router.delete("/:id", async (req, res) => {
  await kb.removeDocument(req.user!, toId(req.params.id, "document id"));
  res.status(204).end();
});

// "2026-03-31" → Date (UTC midnight); "" or null clears it
const day = z
  .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"), z.literal(""), z.null()])
  // "2026-02-31" would roll over to 3 March: refuse it
  .refine((v) => {
    if (!v) return true;
    const d = new Date(v + "T00:00:00Z");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "Not a real date")
  .transform((v) => (v ? new Date(v + "T00:00:00Z") : null));
const docSchema = z
  .object({
    version: z.union([z.string().trim().max(60), z.null()]).transform((v) => v || null),
    effectiveDate: day,
    validUntil: day,
  })
  .partial();

// Version and dates of a knowledge-base document
router.patch("/:id", validateBody(docSchema), async (req, res) => {
  res.json({ success: true, data: await kb.updateDocument(req.user!, toId(req.params.id, "document id"), req.body) });
});

router.post("/:id/reprocess", async (req, res) => {
  await kb.reprocessDocument(req.user!, toId(req.params.id, "document id"));
  res.status(202).json({ success: true });
});

export default router;
