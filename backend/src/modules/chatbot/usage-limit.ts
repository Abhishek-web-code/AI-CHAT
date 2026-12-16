import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { AppError } from "../../middlewares/error.middleware";

/**
 * Per-user daily question limit, so one user cannot use up the shared AI quota.
 * The day runs midnight to midnight in India (IST). Admins have no limit.
 */

const IST_OFFSET_MS = 5.5 * 3_600_000;

/** Today's midnight in India, as a UTC instant. */
export function istDayStart(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - IST_OFFSET_MS);
}

/** null = no limit. */
export function limitFor(user: { role: string; dailyLimit: number | null }): number | null {
  if (user.role === "ADMIN") return null;
  const limit = user.dailyLimit ?? env.USER_DAILY_LIMIT;
  return limit > 0 ? limit : null;
}

export function questionsToday(userId: number) {
  return prisma.chatMessage.count({ where: { role: "user", createdAt: { gte: istDayStart() }, session: { userId } } });
}

/** Questions per user today, for the admin's user list. */
export async function questionsTodayByUser() {
  const rows = await prisma.$queryRaw<{ userId: number; n: number }[]>`
    SELECT s.userId, COUNT(*) AS n FROM chat_messages m
    JOIN chat_sessions s ON s.id = m.sessionId
    WHERE m.role = 'user' AND m.createdAt >= ${istDayStart()} GROUP BY s.userId`;
  return new Map(rows.map((r) => [Number(r.userId), Number(r.n)]));
}

export async function usage(userId: number) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true, dailyLimit: true } });
  const limit = limitFor(user);
  const used = await questionsToday(userId);
  return {
    used,
    limit,
    remaining: limit === null ? null : Math.max(0, limit - used),
    resetsAt: new Date(istDayStart().getTime() + 86_400_000).toISOString(),
  };
}

/** Throws 429 when the user has no questions left today. */
export async function assertWithinLimit(userId: number) {
  const u = await usage(userId);
  if (u.remaining === 0) {
    throw new AppError(
      429,
      `You have used today's limit of ${u.limit} questions. It resets at midnight (IST). Aaj ki limit (${u.limit} sawal) poori ho gayi; raat 12 baje phir se shuru hogi.`,
    );
  }
}
