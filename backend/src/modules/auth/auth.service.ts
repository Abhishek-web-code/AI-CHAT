import bcrypt from "bcryptjs";
import type { User } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { signToken } from "../../utils/jwt";
import type { LoginInput, RegisterInput } from "./auth.schema";
import { assertCanRegister, assertNotLocked, recordBlocked, recordFailure, recordSuccess } from "./login-guard";

// Compared against when the email does not exist, so both cases take the same time.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

export function toPublicUser(user: User) {
  const { passwordHash: _omit, tokenVersion: _v, ...rest } = user;
  return rest;
}

export function issue(user: User) {
  return {
    user: toPublicUser(user),
    token: signToken({ sub: String(user.id), email: user.email, role: user.role, ver: user.tokenVersion }),
  };
}

export async function register(input: RegisterInput, ip?: string) {
  await assertCanRegister(ip);
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw new AppError(409, "Email is already registered");

  // First user becomes ADMIN so the platform can be managed.
  const isFirst = (await prisma.user.count()) === 0;

  const user = await prisma.user.create({
    data: {
      email: input.email,
      name: input.name,
      passwordHash: await bcrypt.hash(input.password, 10),
      role: isFirst ? "ADMIN" : "USER",
    },
  });
  await recordSuccess(user.email, ip, "register", user.id);
  return issue(user);
}

export async function login(input: LoginInput, ip?: string) {
  await assertNotLocked(input.email, ip);
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const ok = await bcrypt.compare(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) {
    const left = await recordFailure(input.email, ip, { userId: user?.id, unknownEmail: !user });
    if (left === 0) throw new AppError(429, "Too many failed login attempts. Please try again in 15 minutes.", { retryAfterSeconds: 900 });
    throw new AppError(401, left <= 2 ? `Invalid email or password. ${left} attempt${left === 1 ? "" : "s"} left before a 15-minute lock.` : "Invalid email or password");
  }
  if (!user.isActive) {
    await recordBlocked(user.email, ip, "login", "disabled", user.id);
    throw new AppError(403, "This account has been disabled. Please contact an admin.");
  }
  await recordSuccess(user.email, ip, "login", user.id);
  return issue(user);
}

/** The logged-in user changes their password. Other devices are logged out; this one gets a new token. */
export async function changePassword(userId: number, currentPassword: string, newPassword: string, ip?: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, "User not found");
  await assertNotLocked(user.email, ip, "change-password", user.id);
  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
    await recordFailure(user.email, ip, { kind: "change-password", userId: user.id });
    // 400, not 401: a 401 would log the user out of the web app.
    throw new AppError(400, "Current password is incorrect");
  }
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { passwordHash: await bcrypt.hash(newPassword, 10), tokenVersion: { increment: 1 } },
  });
  await recordSuccess(user.email, ip, "change-password", user.id);
  return issue(updated);
}

/** An admin sets a new password for a user (e.g. forgotten password). The user is logged out everywhere. */
export async function resetPassword(userId: number, newPassword: string, adminIp?: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, "User not found");
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { passwordHash: await bcrypt.hash(newPassword, 10), tokenVersion: { increment: 1 } },
  });
  await recordSuccess(user.email, adminIp, "admin-reset", user.id); // also lifts a lock
  return toPublicUser(updated);
}
