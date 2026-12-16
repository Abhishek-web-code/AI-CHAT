import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";

/**
 * Brute-force protection, stored in the login_attempts table (survives restarts and
 * gives admins a login history):
 *  - 5 wrong passwords for one email within 15 minutes -> that email is locked for 15 minutes
 *  - 20 wrong passwords from one IP within 15 minutes   -> that IP is locked for 15 minutes
 *  - 10 registrations per IP per hour
 * A successful login, password change or admin reset starts the count again for that email.
 * Attempts made while locked are logged (reason "locked") but do not extend the lock.
 */
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_PER_EMAIL = 5;
const MAX_PER_IP = 20;
const REGISTER_WINDOW_MS = 60 * 60_000;
const MAX_REGISTER_PER_IP = 10;
const KEEP_DAYS = 90;

export type AttemptKind = "login" | "change-password" | "register" | "admin-reset" | "admin-unlock" | "forgot-password" | "reset-password";
const COUNTED = ["wrong_password", "unknown_email"];

const norm = (email: string) => email.trim().toLowerCase();
const ipOf = (ip: string | undefined) => (ip ?? "").slice(0, 64) || null;

function minutes(ms: number) {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  return `${m} minute${m === 1 ? "" : "s"}`;
}

function lockError(until: number, what: string) {
  const wait = until - Date.now();
  return new AppError(429, `Too many ${what}. Please try again in ${minutes(wait)}.`, { retryAfterSeconds: Math.ceil(wait / 1000) });
}

/** Failures counted for the lock: last 15 minutes, after the last success. Newest first. */
async function recentFailures(where: { email?: string; ip?: string | null }) {
  const now = Date.now();
  let since = new Date(now - WINDOW_MS);
  if (where.email) {
    const lastOk = await prisma.loginAttempt.findFirst({
      where: { email: where.email, success: true, kind: { not: "register" } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (lastOk && lastOk.createdAt > since) since = lastOk.createdAt;
  }
  return prisma.loginAttempt.findMany({
    where: { ...where, success: false, reason: { in: COUNTED }, createdAt: { gt: since } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
    take: MAX_PER_IP,
  });
}

/** When the lock (if any) ends, or 0. */
async function lockedUntil(where: { email?: string; ip?: string | null }, max: number) {
  const fails = await recentFailures(where);
  if (fails.length < max) return 0;
  const until = fails[0].createdAt.getTime() + LOCK_MS;
  return until > Date.now() ? until : 0;
}

function log(data: { email: string; ip?: string; kind: AttemptKind; success: boolean; reason?: string; userId?: number | null }) {
  return prisma.loginAttempt.create({
    data: { email: norm(data.email), ip: ipOf(data.ip), kind: data.kind, success: data.success, reason: data.reason ?? null, userId: data.userId ?? null, createdAt: new Date() },
  });
}

/** Throws 429 if this email or IP is locked (and logs the blocked attempt). Call before checking the password. */
export async function assertNotLocked(email: string, ip: string | undefined, kind: AttemptKind = "login", userId?: number) {
  const e = norm(email);
  const until = Math.max(await lockedUntil({ email: e }, MAX_PER_EMAIL), ip ? await lockedUntil({ ip: ipOf(ip) }, MAX_PER_IP) : 0);
  if (until) {
    await log({ email: e, ip, kind, success: false, reason: "locked", userId });
    throw lockError(until, "failed login attempts");
  }
}

/** Logs a wrong password. Returns how many tries are left for this email (0 = now locked). */
export async function recordFailure(email: string, ip: string | undefined, opts: { kind?: AttemptKind; userId?: number | null; unknownEmail?: boolean } = {}) {
  const e = norm(email);
  await log({ email: e, ip, kind: opts.kind ?? "login", success: false, reason: opts.unknownEmail ? "unknown_email" : "wrong_password", userId: opts.userId });
  return Math.max(0, MAX_PER_EMAIL - (await recentFailures({ email: e })).length);
}

/** Logs a success; it also resets the failure count for that email. */
export async function recordSuccess(email: string, ip: string | undefined, kind: AttemptKind, userId: number) {
  await log({ email, ip, kind, success: true, userId });
}

/** Logs an attempt that was refused for another reason (e.g. "disabled"); it does not count toward a lock. */
export async function recordBlocked(email: string, ip: string | undefined, kind: AttemptKind, reason: string, userId?: number) {
  await log({ email, ip, kind, success: false, reason, userId });
}

/** Admin lifts the lock on an email (counts as a success, so the failure count starts again). */
export async function unlock(email: string, adminIp: string | undefined, userId?: number) {
  await log({ email, ip: adminIp, kind: "admin-unlock", success: true, userId });
}

/** Last successful login per user. */
export async function lastLogins(userIds: number[]) {
  if (!userIds.length) return new Map<number, Date>();
  const rows = await prisma.loginAttempt.groupBy({
    by: ["userId"],
    where: { userId: { in: userIds }, success: true, kind: "login" },
    _max: { createdAt: true },
  });
  return new Map(rows.filter((r) => r.userId && r._max.createdAt).map((r) => [r.userId!, r._max.createdAt!]));
}

/** Throws 429 when an IP registers too many accounts. */
export async function assertCanRegister(ip: string | undefined) {
  if (!ip) return;
  const recent = await prisma.loginAttempt.findMany({
    where: { ip: ipOf(ip), kind: "register", success: true, createdAt: { gt: new Date(Date.now() - REGISTER_WINDOW_MS) } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  if (recent.length >= MAX_REGISTER_PER_IP) throw lockError(recent[0].createdAt.getTime() + REGISTER_WINDOW_MS, "sign-ups from this network");
}

/** Login history for admins, newest first. */
export function history(filter: { email?: string; userId?: number; onlyFailed?: boolean; take?: number }) {
  return prisma.loginAttempt.findMany({
    where: {
      ...(filter.email ? { email: norm(filter.email) } : {}),
      ...(filter.userId ? { userId: filter.userId } : {}),
      ...(filter.onlyFailed ? { success: false } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(filter.take ?? 100, 500),
  });
}

/** Current locks (for admins): emails with 5+ counted failures in the window. */
export async function activeLocks() {
  const since = new Date(Date.now() - WINDOW_MS - LOCK_MS);
  const rows = await prisma.loginAttempt.groupBy({
    by: ["email"],
    where: { success: false, reason: { in: COUNTED }, createdAt: { gt: since } },
    _count: true,
  });
  const out: { email: string; lockedUntil: string }[] = [];
  for (const r of rows.filter((x) => x._count >= MAX_PER_EMAIL)) {
    const until = await lockedUntil({ email: r.email }, MAX_PER_EMAIL);
    if (until) out.push({ email: r.email, lockedUntil: new Date(until).toISOString() });
  }
  return out;
}

// Keep 90 days of history.
setInterval(() => {
  prisma.loginAttempt.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } }).catch(() => undefined);
}, 6 * 60 * 60_000).unref();
