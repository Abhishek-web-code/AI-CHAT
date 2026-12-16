import { Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireAuth, requireRole } from "../../middlewares/auth.middleware";
import { AppError } from "../../middlewares/error.middleware";
import { resetPassword, toPublicUser } from "../auth/auth.service";
import { resetPasswordSchema } from "../auth/auth.schema";
import { activeLocks, history } from "../auth/login-guard";
import { makeLinkForUser } from "../auth/password-reset";
import { validateBody } from "../../middlewares/validate.middleware";
import { toId } from "../../utils/id";
import { z } from "zod";
import { listUsers, unlockUser, updateUser } from "./users.service";

const updateUserSchema = z
  .object({
    name: z.string().trim().max(100).optional(),
    role: z.enum(["USER", "ADMIN"]).optional(),
    isActive: z.boolean().optional(),
    // Questions per day: null = the default (USER_DAILY_LIMIT), 0 = no limit
    dailyLimit: z.number().int().min(0).max(100000).nullable().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, "Nothing to update");

const router = Router();

router.use(requireAuth);

router.get("/me", async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user) throw new AppError(404, "User not found");
  res.json({ success: true, data: toPublicUser(user) });
});

/** Admin: set a new password for a user (forgotten password). Logs that user out everywhere. */
router.post("/:id/reset-password", requireRole("ADMIN"), validateBody(resetPasswordSchema), async (req, res) => {
  const user = await resetPassword(toId(req.params.id, "user id"), req.body.newPassword, req.ip);
  res.json({ success: true, data: user, message: "Password reset. The user must log in with the new password." });
});

/** Admin: a one-time link (24 hours) the user opens to choose a new password; the admin gives it to them. */
router.post("/:id/reset-link", requireRole("ADMIN"), async (req, res) => {
  res.json({ success: true, data: await makeLinkForUser(toId(req.params.id, "user id"), `${req.protocol}://${req.get("host")}`) });
});

/** Admin: login history (newest first). ?email=  ?userId=  ?failed=true  ?take=100 */
router.get("/login-attempts", requireRole("ADMIN"), async (req, res) => {
  const q = req.query;
  res.json({
    success: true,
    data: await history({
      email: typeof q.email === "string" ? q.email : undefined,
      userId: q.userId ? toId(q.userId, "user id") : undefined,
      onlyFailed: q.failed === "true",
      take: q.take ? Number(q.take) || 100 : 100,
    }),
    locked: await activeLocks(),
  });
});

/** Admin: all users with usage numbers (chats, questions, last login, lock). */
router.get("/", requireRole("ADMIN"), async (_req, res) => {
  res.json({ success: true, data: await listUsers() });
});

/** Admin: change name, role (USER/ADMIN) or disable/enable an account. */
router.patch("/:id", requireRole("ADMIN"), validateBody(updateUserSchema), async (req, res) => {
  res.json({ success: true, data: await updateUser(req.user!.id, toId(req.params.id, "user id"), req.body) });
});

/** Admin: lift a login lock (too many wrong passwords). */
router.post("/:id/unlock", requireRole("ADMIN"), async (req, res) => {
  res.json({ success: true, data: await unlockUser(toId(req.params.id, "user id"), req.ip), message: "Login lock removed" });
});

export default router;
