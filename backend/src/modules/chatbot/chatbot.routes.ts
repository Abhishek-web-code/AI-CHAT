import { Router } from "express";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import { upload } from "../../middlewares/upload.middleware";
import { createSessionSchema, feedbackSchema, sendMessageSchema, updateSessionSchema } from "./chatbot.schema";
import * as ctrl from "./chatbot.controller";
import { usage } from "./usage-limit";

const router = Router();

router.use(requireAuth);

router.post("/sessions", validateBody(createSessionSchema), ctrl.createSession);
// Questions asked today and the daily limit (limit/remaining null = no limit).
router.get("/usage", async (req, res) => {
  res.json({ success: true, data: await usage(req.user!.id) });
});
router.get("/sessions", ctrl.listSessions);
router.patch("/sessions/:sessionId", validateBody(updateSessionSchema), ctrl.updateSession);
router.get("/sessions/:sessionId/messages", ctrl.getMessages);
router.post("/sessions/:sessionId/messages", validateBody(sendMessageSchema), ctrl.sendMessage);
router.post("/sessions/:sessionId/files", upload.array("files", 5), ctrl.uploadFiles);
router.get("/sessions/:sessionId/attachments/:file", ctrl.getAttachment);
router.delete("/sessions/:sessionId", ctrl.deleteSession);
router.post("/messages/:messageId/feedback", validateBody(feedbackSchema), ctrl.feedback);

export default router;
