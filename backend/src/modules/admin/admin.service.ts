import { prisma } from "../../lib/prisma";
import { groqProvider } from "../../ai/providers/groq.provider";
import { activeLocks } from "../auth/login-guard";
import { answerCacheStats } from "../chatbot/answer-cache";

const DAY = 86_400_000;

/** Start of the day (server local time) n days ago. */
function daysAgo(n: number) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return new Date(d.getTime() - n * DAY);
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Numbers for the admin dashboard. */
export async function stats() {
  const today = daysAgo(0);
  const week = daysAgo(6);
  const since14 = daysAgo(13);
  const last24h = new Date(Date.now() - DAY);

  const [
    users, activeUsers, admins, newUsers,
    chats, questionsTotal, questionsToday, questionsWeek,
    up, down,
    verifiedActive, verifiedPending,
    kbs, docs, docsFailed,
    loginOk, loginFailed, locks,
    daily, topUsers, reasons, evalCases,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { isActive: true } }),
    prisma.user.count({ where: { role: "ADMIN" } }),
    prisma.user.count({ where: { createdAt: { gte: week } } }),
    prisma.chatSession.count(),
    prisma.chatMessage.count({ where: { role: "user" } }),
    prisma.chatMessage.count({ where: { role: "user", createdAt: { gte: today } } }),
    prisma.chatMessage.count({ where: { role: "user", createdAt: { gte: week } } }),
    prisma.chatMessage.count({ where: { feedback: "up" } }),
    prisma.chatMessage.count({ where: { feedback: "down" } }),
    prisma.verifiedAnswer.count({ where: { status: "active" } }),
    prisma.verifiedAnswer.count({ where: { status: "pending" } }),
    prisma.knowledgeBase.count(),
    prisma.document.count(),
    prisma.document.count({ where: { status: "FAILED" } }),
    prisma.loginAttempt.count({ where: { kind: "login", success: true, createdAt: { gte: last24h } } }),
    prisma.loginAttempt.count({ where: { success: false, createdAt: { gte: last24h } } }),
    activeLocks(),
    prisma.$queryRaw<{ day: Date; questions: number; down: number }[]>`
      SELECT CAST(m.createdAt AS date) AS day,
             SUM(CASE WHEN m.role = 'user' THEN 1 ELSE 0 END) AS questions,
             SUM(CASE WHEN m.feedback = 'down' THEN 1 ELSE 0 END) AS down
      FROM chat_messages m WHERE m.createdAt >= ${since14}
      GROUP BY CAST(m.createdAt AS date)`,
    prisma.$queryRaw<{ id: number; name: string | null; email: string; questions: number }[]>`
      SELECT TOP 5 u.id, u.name, u.email, COUNT(*) AS questions
      FROM chat_messages m JOIN chat_sessions s ON s.id = m.sessionId JOIN users u ON u.id = s.userId
      WHERE m.role = 'user' AND m.createdAt >= ${week}
      GROUP BY u.id, u.name, u.email ORDER BY COUNT(*) DESC`,
    prisma.chatMessage.groupBy({ by: ["feedbackReason"], where: { feedback: "down" }, _count: { _all: true } }),
    prisma.evalCase.count(),
  ]);

  // One row per day, including days without activity.
  const byDay = new Map(daily.map((d) => [ymd(new Date(d.day)), d]));
  const days = Array.from({ length: 14 }, (_, i) => {
    const key = ymd(new Date(since14.getTime() + i * DAY));
    const row = byDay.get(key);
    return { day: key, questions: Number(row?.questions ?? 0), down: Number(row?.down ?? 0) };
  });

  return {
    users: { total: users, active: activeUsers, disabled: users - activeUsers, admins, newThisWeek: newUsers },
    chats: { sessions: chats, questions: questionsTotal, today: questionsToday, thisWeek: questionsWeek },
    feedback: {
      up, down, satisfaction: up + down ? Math.round((up / (up + down)) * 100) : null,
      // 👎 by reason, most common first ("none" = no reason given)
      reasons: reasons.map((r) => ({ reason: r.feedbackReason ?? "none", count: r._count._all })).sort((a, b) => b.count - a.count),
    },
    evalCases,
    verified: { active: verifiedActive, pending: verifiedPending },
    knowledge: { knowledgeBases: kbs, documents: docs, failedDocuments: docsFailed },
    logins: { successLast24h: loginOk, failedLast24h: loginFailed, lockedNow: locks.length },
    ai: groqProvider.status(),
    cache: answerCacheStats(),
    days,
    topUsers: topUsers.map((u) => ({ ...u, questions: Number(u.questions) })),
  };
}
