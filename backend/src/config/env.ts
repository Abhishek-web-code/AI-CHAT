import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(5000),
  CORS_ORIGIN: z.string().default("*"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  GROQ_API_KEY: z.string().optional().default(""),
  GROQ_MODEL: z.string().default("openai/gpt-oss-120b"),
  // Tried in order when GROQ_MODEL hits its rate limit (429). Comma-separated. Empty = no fallback.
  GROQ_FALLBACK_MODEL: z.string().default("openai/gpt-oss-20b"),
  // Model used when a message includes images. Empty = image questions disabled.
  GROQ_VISION_MODEL: z.string().default("qwen/qwen3.8-27b"),
  // Backup AI provider: any OpenAI-compatible API (Google Gemini, OpenRouter, Ollama ...).
  // Used when every Groq model is rate-limited or Groq is down. Empty = no backup.
  FALLBACK_API_URL: z.string().optional().default(""),
  FALLBACK_API_KEY: z.string().optional().default(""),
  FALLBACK_MODEL: z.string().optional().default(""),
  // Backup model for small jobs (search planning, fact check, query rewrite); empty = FALLBACK_MODEL.
  FALLBACK_HELPER_MODEL: z.string().optional().default(""),
  // Can the backup model read images? (Gemini: yes)
  FALLBACK_VISION: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  // Built-in lightweight web search (DuckDuckGo + Google News, no API key, few tokens).
  // Results are added to the prompt, so every model can answer current questions.
  WEB_SEARCH: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  // Groq built-in browser_search (openai/gpt-oss-* only). Very token-hungry (20k-77k per answer):
  // used only when WEB_SEARCH found nothing.
  GROQ_WEB_SEARCH: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  UPLOAD_DIR: z.string().default("uploads"),
  VECTOR_STORE_DIR: z.string().default("vector_store"),
  EMBEDDING_MODEL: z.string().default("Xenova/multilingual-e5-small"),
  MAX_UPLOAD_MB: z.coerce.number().default(25),
  RAG_TOP_K: z.coerce.number().default(6),
  RAG_MIN_SCORE: z.coerce.number().default(0.78),
  // Knowledge-base documents older than this (by effective date, or the year in the file name) get an "may be outdated" warning. 0 = never.
  DOC_STALE_MONTHS: z.coerce.number().int().min(0).default(24),
  // Local cross-encoder that re-orders search results by how well they answer the question.
  // Empty = off. RERANK_CANDIDATES = how many hybrid-search results it reads.
  // mxbai-rerank-xsmall: best on our HR-manual test (MRR 0.78 -> 0.94), ~0.7 s per question on CPU.
  RERANK_MODEL: z.string().default("mixedbread-ai/mxbai-rerank-xsmall-v1"),
  RERANK_CANDIDATES: z.coerce.number().default(12),
  // Helper jobs move from QUERY_REWRITE_MODEL to the backup provider when that model has this
  // many requests (or fewer) left today, so the rest stays for answers.
  HELPER_RESERVE: z.coerce.number().default(15),
  // Answer cache: the same standalone question gets the stored answer (no AI call).
  ANSWER_CACHE: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  // Questions a user may ask per day (IST), so one user cannot use up the AI quota. 0 = no limit.
  // Admins have no limit; an admin can set a different limit per user.
  USER_DAILY_LIMIT: z.coerce.number().int().min(0).default(50),
  // Nightly quality check: AUTO_EVAL_CASES questions from the test set at AUTO_EVAL_HOUR (IST), a different
  // part each night, plus the cases added from wrong answers. Skipped when the AI quota is low.
  AUTO_EVAL: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  AUTO_EVAL_HOUR: z.coerce.number().int().min(0).max(23).default(2),
  AUTO_EVAL_CASES: z.coerce.number().int().min(1).max(100).default(15),
  ANSWER_CACHE_HOURS: z.coerce.number().default(24), // answers with web/news results: 30 minutes
  // Self-check: a small model compares numbers/dates/names in sourced answers with the sources.
  FACT_CHECK: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  // How close (cosine, 0-1) a question must be to a verified question for that answer to be
  // offered to the model. The model then decides whether it really answers the question.
  VERIFIED_MIN_SCORE: z.coerce.number().default(0.87),
  // Small/fast model that rewrites questions into standalone English search queries. Empty = off.
  QUERY_REWRITE_MODEL: z.string().default("openai/gpt-oss-20b"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 chars"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  // "Forgot password" e-mails. Without SMTP_HOST the request goes to the admins instead.
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"), // true for port 465
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  SMTP_FROM: z.string().optional().default(""),
  // The address users open the app at, for links in e-mails (default: the address of the request)
  APP_URL: z.string().optional().default(""),
  RESET_LINK_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
