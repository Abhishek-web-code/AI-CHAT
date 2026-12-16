import type { Request, Response } from "express";
import * as authService from "./auth.service";

export async function register(req: Request, res: Response) {
  res.status(201).json({ success: true, data: await authService.register(req.body, req.ip) });
}

export async function login(req: Request, res: Response) {
  res.json({ success: true, data: await authService.login(req.body, req.ip) });
}

export async function changePassword(req: Request, res: Response) {
  const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
  res.json({ success: true, data: await authService.changePassword(req.user!.id, currentPassword, newPassword, req.ip) });
}
