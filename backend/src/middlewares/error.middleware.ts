import Groq from "groq-sdk";
import OpenAI from "openai";
import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { MulterError } from "multer";
import { env } from "../config/env";

export class AppError extends Error {
  constructor(public statusCode: number, message: string, public details?: unknown) {
    super(message);
    this.name = "AppError";
  }
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, `Route not found: ${req.method} ${req.originalUrl}`));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({ success: false, message: "Validation failed", errors: err.flatten() });
  }

  if ((err as { type?: string })?.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Request too large. Please send smaller or fewer images." });
  }

  if (err instanceof MulterError) {
    const msg = err.code === "LIMIT_FILE_SIZE" ? `File too large (max ${env.MAX_UPLOAD_MB} MB)` : err.message;
    return res.status(400).json({ success: false, message: msg });
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({ success: false, message: err.message, details: err.details });
  }

  // Upstream AI provider rate limit (Groq 429)
  if ((err as { status?: number })?.status === 429) {
    return res.status(429).json({
      success: false,
      message: "AI usage limit reached for now. Please try again in a few minutes.",
    });
  }

  // Other AI provider errors (bad API key, model not found, provider down): not the user's fault.
  // Never pass the provider's 401 through: the web app would log the user out.
  if (err instanceof Groq.APIError || err instanceof OpenAI.APIError) {
    console.error("[ai] provider error:", (err as Error).message);
    return res.status(503).json({
      success: false,
      message: "The AI service is not available right now. Please try again later.",
      ...(env.NODE_ENV === "development" && { error: (err as Error).message }),
    });
  }

  const error = err as Error;
  console.error(error);
  return res.status(500).json({
    success: false,
    message: "Internal server error",
    ...(env.NODE_ENV === "development" && { error: error?.message, stack: error?.stack }),
  });
}
