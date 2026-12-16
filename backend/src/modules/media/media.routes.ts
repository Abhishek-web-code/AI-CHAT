import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import { entities, entitiesForMessage } from "./media.service";

const router = Router();
router.use(requireAuth);

const schema = z.object({
  names: z.array(z.string().trim().min(3).max(80)).min(1).max(10),
  // The answer these names come from: the result is saved with it (shown at once next time).
  messageId: z.number().int().positive().optional(),
});

/** Pictures and short descriptions (Wikipedia) for names mentioned in an answer. */
router.post("/entities", validateBody(schema), async (req, res) => {
  const { names, messageId } = req.body as { names: string[]; messageId?: number };
  res.json({ success: true, data: messageId ? await entitiesForMessage(req.user!.id, messageId, names) : await entities(names) });
});

export default router;
