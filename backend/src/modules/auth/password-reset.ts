import crypto from "crypto";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { recordBlocked, recordSuccess } from "./login-guard";

/**
 * "Forgot password":
 *  - With SMTP set up, a one-time link is e-mailed to the user (valid RESET_LINK_MINUTES).
 *  - Without it, the request waits for an admin (Admin → Users), who makes a link (valid 24 hours)
 *    and gives it to the user, e.g. on chat.
 * Only the SHA-256 of the link's secret is stored. The answer never tells whether the e-mail
 * has an account. Limits: 3 requests per e-mail and 10 per IP per hour.
 */
const ADMIN_LINK_HOURS = 24;
const HOUR = 60 * 60_000;
const MAX_PER_EMAIL = 3;
const MAX_PER_IP = 10;

const sha = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");

/**
 * E-mail needs APP_URL too: e-mailed links must not be built from the request's Host header,
 * which a stranger could fake to get a victim's link pointing at their own site.
 */
export const emailEnabled = () => Boolean(env.SMTP_HOST && env.APP_URL);

/** The page a reset link opens: the app with ?reset=<token>. baseUrl: the admin's own request (trusted). */
export function resetLink(token: string, baseUrl?: string) {
  const base = (env.APP_URL || baseUrl || `http://localhost:${env.PORT}`).replace(/\/+$/, "");
  return `${base}/?reset=${encodeURIComponent(token)}`;
}

let transport: nodemailer.Transporter | null = null;
function mailer() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
  }
  return transport;
}

async function sendResetMail(to: string, name: string | null, link: string) {
  const hello = name ? `Hi ${name},` : "Hi,";
  await mailer().sendMail({
    from: env.SMTP_FROM || env.SMTP_USER,
    to,
    subject: "Reset your AI Training password",
    text: `${hello}\n\nSomeone (hopefully you) asked to reset the password of your AI Training account.\nOpen this link to choose a new password (it works once, for ${env.RESET_LINK_MINUTES} minutes):\n\n${link}\n\nIf you did not ask for this, ignore this e-mail: your password stays the same.`,
    html: `<p>${hello.replace(/[<>&]/g, "")}</p><p>Someone (hopefully you) asked to reset the password of your AI Training account.</p>
<p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#fff;border-radius:8px;text-decoration:none">Choose a new password</a></p>
<p style="color:#666">The link works once, for ${env.RESET_LINK_MINUTES} minutes. If you did not ask for this, ignore this e-mail: your password stays the same.</p>`,
  });
}

/** Counts this request and refuses (429) over the hourly limits. Logged in the login history. */
async function limit(email: string, ip: string | undefined, userId?: number) {
  const since = new Date(Date.now() - HOUR);
  const [byEmail, byIp] = await Promise.all([
    prisma.loginAttempt.count({ where: { kind: "forgot-password", email, createdAt: { gt: since } } }),
    ip ? prisma.loginAttempt.count({ where: { kind: "forgot-password", ip: ip.slice(0, 64), createdAt: { gt: since } } }) : 0,
  ]);
  if (byEmail >= MAX_PER_EMAIL || byIp >= MAX_PER_IP) {
    throw new AppError(429, "Too many reset requests. Please try again in an hour.", { retryAfterSeconds: 3600 });
  }
  // Not a success: a success would reset the wrong-password count for this e-mail.
  await recordBlocked(email, ip, "forgot-password", "reset_requested", userId);
}

/** Starts a reset. Same answer whether or not the e-mail has an account. */
export async function requestReset(email: string, ip: string | undefined) {
  if (env.SMTP_HOST && !env.APP_URL) console.warn("[reset] SMTP_HOST is set but APP_URL is empty: reset requests go to the admins. Set APP_URL to e-mail them.");
  const user = await prisma.user.findUnique({ where: { email } });
  await limit(email, ip, user?.id);
  const via: "email" | "admin" = emailEnabled() ? "email" : "admin";
  if (user && user.isActive) {
    if (via === "email") {
      const token = newToken();
      const row = await prisma.passwordReset.create({
        data: { userId: user.id, tokenHash: sha(token), channel: "email", status: "sent", ip: ip?.slice(0, 64), expiresAt: new Date(Date.now() + env.RESET_LINK_MINUTES * 60_000) },
      });
      try {
        await sendResetMail(user.email, user.name, resetLink(token));
      } catch (err) {
        // Mail server down: let an admin handle it instead of losing the request.
        console.error("[reset] e-mail failed, the request goes to the admins:", (err as Error).message);
        await prisma.passwordReset.update({ where: { id: row.id }, data: { tokenHash: null, channel: "admin", status: "pending", expiresAt: null } });
      }
    } else {
      const open = await prisma.passwordReset.findFirst({ where: { userId: user.id, status: "pending" } });
      if (!open) await prisma.passwordReset.create({ data: { userId: user.id, channel: "admin", status: "pending", ip: ip?.slice(0, 64) } });
    }
  }
  return {
    via,
    message:
      via === "email"
        ? "If this e-mail has an account, a link to reset the password has been sent to it. Check your inbox (and spam folder)."
        : "If this e-mail has an account, your request has been sent to the admin. They will give you a link to set a new password.",
  };
}

/** The open reset for a link, or a 400. */
async function findValid(token: string) {
  const row = token ? await prisma.passwordReset.findFirst({ where: { tokenHash: sha(token), status: "sent" }, include: { user: true } }) : null;
  if (!row || !row.expiresAt || row.expiresAt.getTime() < Date.now() || !row.user.isActive) {
    throw new AppError(400, "This reset link is invalid or has expired. Please ask for a new one.");
  }
  return row;
}

/** For the reset page: whose password the link changes (e-mail partly hidden). */
export async function checkToken(token: string) {
  const row = await findValid(token);
  const [name, domain] = row.user.email.split("@");
  return { email: `${name.slice(0, 2)}${"•".repeat(Math.max(1, name.length - 2))}@${domain}`, expiresAt: row.expiresAt };
}

/** Sets the new password; the link and any other open request of the user stop working. Logs out everywhere. */
export async function resetWithToken(token: string, newPassword: string, ip?: string) {
  const row = await findValid(token);
  // Mark used first, so the same link cannot be used twice at the same moment.
  const claimed = await prisma.passwordReset.updateMany({ where: { id: row.id, status: "sent" }, data: { status: "used", usedAt: new Date() } });
  if (!claimed.count) throw new AppError(400, "This reset link is invalid or has expired. Please ask for a new one.");
  await prisma.passwordReset.updateMany({ where: { userId: row.userId, status: { in: ["pending", "sent"] } }, data: { status: "closed" } });
  const user = await prisma.user.update({
    where: { id: row.userId },
    data: { passwordHash: await bcrypt.hash(newPassword, 10), tokenVersion: { increment: 1 } },
  });
  await recordSuccess(user.email, ip, "reset-password", user.id); // also lifts a lock
  return user;
}

// ---------- Admin ----------

/** Requests waiting for an admin, and admin-made links not used yet. */
export async function listRequests() {
  const rows = await prisma.passwordReset.findMany({
    where: { channel: "admin", OR: [{ status: "pending" }, { status: "sent", expiresAt: { gt: new Date() } }] },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { user: { select: { id: true, email: true, name: true, isActive: true } } },
  });
  return rows.map((r) => ({ id: r.id, status: r.status, createdAt: r.createdAt, expiresAt: r.expiresAt, ip: r.ip, user: r.user }));
}

/** Makes a new link for a request (an earlier link of it stops working). */
export async function makeLink(id: number, baseUrl: string) {
  const row = await prisma.passwordReset.findUnique({ where: { id }, include: { user: true } });
  if (!row || row.channel !== "admin" || !["pending", "sent"].includes(row.status)) throw new AppError(404, "Request not found");
  if (!row.user.isActive) throw new AppError(400, "This account is disabled. Enable it first.");
  const token = newToken();
  const expiresAt = new Date(Date.now() + ADMIN_LINK_HOURS * HOUR);
  await prisma.passwordReset.update({ where: { id }, data: { tokenHash: sha(token), status: "sent", expiresAt } });
  return { link: resetLink(token, baseUrl), expiresAt };
}

/** Admin makes a link for any user (e.g. they asked in person). Their other open requests close. */
export async function makeLinkForUser(userId: number, baseUrl: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, "User not found");
  if (!user.isActive) throw new AppError(400, "This account is disabled. Enable it first.");
  await prisma.passwordReset.updateMany({ where: { userId, status: { in: ["pending", "sent"] } }, data: { status: "closed" } });
  const row = await prisma.passwordReset.create({ data: { userId, channel: "admin", status: "pending" } });
  return makeLink(row.id, baseUrl);
}

/** Admin closes a request without a link. */
export async function dismiss(id: number) {
  const done = await prisma.passwordReset.updateMany({ where: { id, channel: "admin", status: { in: ["pending", "sent"] } }, data: { status: "closed" } });
  if (!done.count) throw new AppError(404, "Request not found");
}

export const pendingCount = () => prisma.passwordReset.count({ where: { channel: "admin", status: "pending" } });
