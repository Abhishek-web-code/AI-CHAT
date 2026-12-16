import app from "./app";
import { env } from "./config/env";
import { prisma } from "./lib/prisma";
import { warmUpEmbeddings } from "./ai/embeddings/embedding.service";
import { warmUpReranker } from "./ai/rag/reranker";
import { resumePendingDocuments } from "./modules/documents/document.processor";
import { startQualitySchedule } from "./modules/quality/nightly";

async function bootstrap() {
  try {
    await prisma.$connect();
    console.log("Connected to SQL Server");
    await resumePendingDocuments();
  } catch (e) {
    console.error("Database connection failed:", (e as Error).message);
  }

  const server = app.listen(env.PORT, () => {
    console.log(`Server running on http://localhost:${env.PORT} (${env.NODE_ENV})`);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${env.PORT} is already in use: the server is probably already running in another terminal.`);
      console.error(`Open http://localhost:${env.PORT}, or stop the other server (Ctrl+C there), or change PORT in .env.`);
      process.exit(1);
    }
    throw err;
  });

  warmUpEmbeddings();
  warmUpReranker();
  startQualitySchedule().catch((err) => console.warn("[quality] schedule not started:", (err as Error).message));

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down...`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

bootstrap();
