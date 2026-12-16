import type { Request, Response } from "express";
import * as authService from "./auth.service";
import * as reset from "./password-reset";

export async function register(req: Request, res: Response) {
  res.status(201).json({ success: true, data: await authService.register(req.body, req.ip) });
}

export async function login(req: Request, res: Response) {
  res.json({ success: true, data: await authService.login(req.body, req.ip) });
}

export async function forgotPassword(req: Request, res: Response) {
  res.json({ success: true, data: await reset.requestReset(req.body.email, req.ip) });
}

export async function checkResetToken(req: Request, res: Response) {
  res.json({ success: true, data: await reset.checkToken(req.body.token) });
}

/** Sets the new password and logs the user in (all other devices are logged out). */
export async function resetPassword(req: Request, res: Response) {
  const user = await reset.resetWithToken(req.body.token, req.body.newPassword, req.ip);
  res.json({ success: true, data: authService.issue(user) });
}

export async function changePassword(req: Request, res: Response) {
  const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
  res.json({ success: true, data: await authService.changePassword(req.user!.id, currentPassword, newPassword, req.ip) });
}
