import type { NextFunction, Request, Response } from "express";
import { verifyToken } from "../utils/jwt";
import { prisma } from "../lib/prisma";
import { AppError } from "./error.middleware";

/**
 * Checks the JWT, then the user in the database: so a password change/reset logs out old
 * tokens, a deleted or disabled user is locked out, and a role change applies without logging in again.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return next(new AppError(401, "Missing or invalid Authorization header"));

  let payload;
  try {
    payload = verifyToken(header.slice(7));
  } catch {
    return next(new AppError(401, "Invalid or expired token"));
  }
  // Tokens issued before the switch to numeric ids carry a GUID: they must log in again.
  if (!/^\d+$/.test(String(payload.sub))) return next(new AppError(401, "Session expired, please login again"));

  try {
    const user = await prisma.user.findUnique({
      where: { id: Number(payload.sub) },
      select: { id: true, email: true, role: true, tokenVersion: true, isActive: true },
    });
    if (!user) return next(new AppError(401, "Account not found, please login again"));
    if (!user.isActive) return next(new AppError(401, "Your account has been disabled. Please contact an admin."));
    if ((payload.ver ?? 0) !== user.tokenVersion) return next(new AppError(401, "Your password was changed, please login again"));
    req.user = { id: user.id, email: user.email, role: user.role };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles: string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError(401, "Unauthorized"));
    if (!roles.includes(req.user.role)) return next(new AppError(403, "Forbidden"));
    next();
  };
}
