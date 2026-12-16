import { Router } from "express";
import { toId } from "../../utils/id";
import { z } from "zod";
import { requireAuth, requireRole } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import * as verified from "./verified.service";

const router = Router();

router.use(requireAuth, requireRole("ADMIN"));

const createSchema = z.object({
  question: z.string().trim().min(3).max(2000),
  answer: z.string().trim().min(1).max(8000),
});
const updateSchema = z
  .object({
    question: z.string().trim().min(3).max(2000).optional(),
    answer: z.string().trim().min(1).max(8000).optional(),
    status: z.enum(["active", "pending"]).optional(),
  })
  .refine((d) => Object.keys(d).length > 0, "Nothing to update");

const id = (req: { params: Record<string, unknown> }) => toId(req.params.id, "verified answer id");

router.get("/", async (req, res) => {
  const status = req.query.status === "active" || req.query.status === "pending" ? req.query.status : undefined;
  res.json({ success: true, data: await verified.list(status) });
});

router.post("/", validateBody(createSchema), async (req, res) => {
  res.status(201).json({ success: true, data: await verified.create({ ...req.body, status: "active", createdById: req.user!.id }) });
});

router.patch("/:id", validateBody(updateSchema), async (req, res) => {
  res.json({ success: true, data: await verified.update(id(req), req.body) });
});

router.delete("/:id", async (req, res) => {
  await verified.remove(id(req));
  res.status(204).end();
});

export default router;
