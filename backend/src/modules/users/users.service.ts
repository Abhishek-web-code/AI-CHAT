import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { toPublicUser } from "../auth/auth.service";
import { activeLocks, lastLogins, unlock } from "../auth/login-guard";
import { limitFor, questionsTodayByUser } from "../chatbot/usage-limit";

/** All users with usage numbers, newest first (admin page). */
export async function listUsers() {
  const users = await prisma.user.findMany({
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { chatSessions: true, documents: true } } },
  });
  const ids = users.map((u) => u.id);
  const [questions, logins, locks, today] = await Promise.all([
    prisma.$queryRaw<{ userId: number; n: number }[]>`
      SELECT s.userId, COUNT(*) AS n FROM chat_messages m
      JOIN chat_sessions s ON s.id = m.sessionId
      WHERE m.role = 'user' GROUP BY s.userId`,
    lastLogins(ids),
    activeLocks(),
    questionsTodayByUser(),
  ]);
  const asked = new Map(questions.map((q) => [Number(q.userId), Number(q.n)]));
  const locked = new Map(locks.map((l) => [l.email, l.lockedUntil]));
  return users.map(({ _count, ...u }) => ({
    ...toPublicUser(u),
    chats: _count.chatSessions,
    documents: _count.documents,
    questions: asked.get(u.id) ?? 0,
    questionsToday: today.get(u.id) ?? 0,
    // The limit in force: the user's own (dailyLimit), else the default; null = no limit.
    limitToday: limitFor(u),
    lastLoginAt: logins.get(u.id)?.toISOString() ?? null,
    lockedUntil: locked.get(u.email.toLowerCase()) ?? null,
  }));
}

/**
 * Admin changes a user's name, role, active flag or daily question limit (null = the default, 0 = no limit).
 * An admin cannot demote or disable themselves, and there is always one active admin left.
 */
export async function updateUser(
  adminId: number,
  userId: number,
  data: { name?: string; role?: "USER" | "ADMIN"; isActive?: boolean; dailyLimit?: number | null },
) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, "User not found");

  const demotes = data.role === "USER" && user.role === "ADMIN";
  const disables = data.isActive === false && user.isActive;
  if (userId === adminId && (demotes || disables)) {
    throw new AppError(400, "You cannot remove your own admin role or disable your own account");
  }
  if ((demotes || disables) && user.role === "ADMIN") {
    const otherAdmins = await prisma.user.count({ where: { role: "ADMIN", isActive: true, id: { not: userId } } });
    if (!otherAdmins) throw new AppError(400, "At least one active admin is required");
  }

  const updated = await prisma.user.update({
    where: { id: userId },
    data: {
      ...(data.name !== undefined ? { name: data.name || null } : {}),
      ...(data.role ? { role: data.role } : {}),
      ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      ...(data.dailyLimit !== undefined ? { dailyLimit: data.dailyLimit } : {}),
    },
  });
  return toPublicUser(updated);
}

/** Admin lifts a login lock (too many wrong passwords) for a user. */
export async function unlockUser(userId: number, adminIp?: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, "User not found");
  await unlock(user.email, adminIp, user.id);
  return toPublicUser(user);
}
