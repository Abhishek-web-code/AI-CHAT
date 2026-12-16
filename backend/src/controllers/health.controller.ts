import type { Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { groqProvider } from "../ai/providers/groq.provider";

export async function getHealth(_req: Request, res: Response) {
  let database: "up" | "down" = "down";
  let dbError: string | undefined;

  try {
    await prisma.$queryRaw`SELECT 1`;
    database = "up";
  } catch (e) {
    dbError = (e as Error).message;
  }

  res.status(database === "up" ? 200 : 503).json({
    status: database === "up" ? "ok" : "degraded",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    services: {
      database,
      ai: groqProvider.status(),
    },
    ...(dbError && { dbError }),
  });
}
