import Groq from "groq-sdk";
import OpenAI from "openai";
import { env } from "../../config/env";

export type ChatRole = "system" | "user" | "assistant";
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: ChatRole;
  /** A string, or text + image parts (user messages only, vision models only). */
  content: string | ContentPart[];
}

export interface ChatOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** Let the model search the web (Groq browser_search). Defaults to GROQ_WEB_SEARCH. */
  webSearch?: boolean;
  /** Don't switch to other Groq models on rate limit (e.g. vision requests: they can't see images). */
  noFallback?: boolean;
  /**
   * "helper": a small background job (query rewrite, search plan, calculation plan, fact check).
   * Helpers use QUERY_REWRITE_MODEL while it has more than HELPER_RESERVE requests left today,
   * then the backup provider, so the rest of the Groq quota is kept for answers.
   */
  task?: "chat" | "helper";
}

/** Rate-limit state Groq reports in its response headers. */
interface Quota {
  limitRequests?: number; // per day
  remainingRequests?: number;
  requestsResetAt?: number;
  limitTokens?: number; // per minute
  remainingTokens?: number;
  updatedAt: number;
}

/** "2m59.56s", "7.66s", "1h2m3s", "120ms" -> ms */
function durationMs(v: string | null) {
  if (!v) return undefined;
  const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?$/.exec(v.trim());
  if (!m) return undefined;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000 + Number(m[4] ?? 0);
}

/**
 * Where a request goes: a Groq model, or the backup provider (FALLBACK_*): any
 * OpenAI-compatible API such as Google Gemini, OpenRouter or a local Ollama.
 */
interface Target {
  kind: "groq" | "backup";
  model: string;
}
const label = (t: Target) => (t.kind === "groq" ? t.model : `backup:${t.model}`);

function isRateLimit(err: unknown) {
  return (err as { status?: number })?.status === 429;
}

/** Reads "Please try again in 8m26.3s" from a 429 message; defaults to 60s. */
function retryAfterMs(err: unknown) {
  const m = /try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec((err as Error)?.message ?? "");
  if (!m || !(m[1] || m[2] || m[3])) return 60_000;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
}

/** Groq 400 when the model produced a malformed tool call (happens now and then with browser_search). */
function isFailedGeneration(err: unknown) {
  const e = err as { status?: number; message?: string };
  return e?.status === 400 && /failed_generation|Parsing failed|tool call validation/i.test(e.message ?? "");
}

/** A request that got no answer in time: the provider is overloaded, so don't wait for it again. */
function isTimeout(err: unknown) {
  const e = err as { name?: string; message?: string };
  return /timeout/i.test(e?.name ?? "") || /timed? ?out/i.test(e?.message ?? "");
}

/** The backup can hang when Google is overloaded (gemini-3.8-flash took 60s+ for "Say OK"): give up sooner. */
const BACKUP_TIMEOUT_MS = 45_000;

/** Network errors, timeouts and 5xx: worth one more try. */
function isTransient(err: unknown) {
  const status = (err as { status?: number })?.status;
  return status === undefined || status === 408 || status >= 500;
}

/** Auth/quota problems with a provider: skip it instead of failing the whole request. */
function isProviderDown(err: unknown) {
  const status = (err as { status?: number })?.status;
  return status === 401 || status === 402 || status === 403 || status === 404;
}

/** Only the gpt-oss models on Groq support Groq's built-in browser_search. */
const supportsWebSearch = (t: Target) => t.kind === "groq" && /gpt-oss/.test(t.model);

const hasImages = (messages: ChatMessage[]) =>
  messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));

const NO_SEARCH_NOTE: ChatMessage = {
  role: "system",
  content:
    "Web search is unavailable right now. For facts you cannot be sure about (dates, numbers, current office holders, news), say clearly that you could not verify them instead of guessing.",
};

/**
 * Gemini's OpenAI-compatible API keeps only ONE system message (tested: with a system prompt
 * holding the knowledge-base excerpts and a later system language rule, the excerpts were
 * dropped and the model answered from memory). For the backup: the system messages before the
 * first chat turn become one, and later ones are sent as user notes, where they still apply.
 */
function oneSystemMessage(messages: ChatMessage[]): ChatMessage[] {
  const lead: string[] = [];
  let i = 0;
  for (; i < messages.length && messages[i].role === "system"; i++) lead.push(messages[i].content as string);
  const rest = messages.slice(i).map((m) =>
    m.role === "system" ? { role: "user" as const, content: `(Instruction for your reply: ${m.content as string})` } : m,
  );
  return lead.length ? [{ role: "system", content: lead.join("\n\n") }, ...rest] : rest;
}

type GroqParams = Parameters<Groq["chat"]["completions"]["create"]>[0];
interface Completion {
  choices: { message?: { content?: string | null } }[];
  usage?: { total_tokens?: number } | null;
  model: string;
}
type Chunk = { choices: { delta?: { content?: string | null } }[] };

class GroqProvider {
  /** target label -> time until which it is known to be rate-limited / unavailable */
  private limitedUntil = new Map<string, number>();
  /** Groq model -> latest quota from response headers */
  private quota = new Map<string, Quota>();
  private client: Groq | null = null;
  private backup: OpenAI | null = null;

  isConfigured() {
    return Boolean(env.GROQ_API_KEY) || this.hasBackup();
  }

  hasBackup() {
    return Boolean(env.FALLBACK_API_URL && env.FALLBACK_MODEL);
  }

  /** For /api/health */
  status() {
    const now = Date.now();
    const limited = [...this.limitedUntil].filter(([, until]) => until > now).map(([name, until]) => ({ name, seconds: Math.round((until - now) / 1000) }));
    return {
      groq: env.GROQ_API_KEY ? "configured" : "missing_api_key",
      backup: this.hasBackup()
        ? `configured (${env.FALLBACK_MODEL}${env.FALLBACK_HELPER_MODEL && env.FALLBACK_HELPER_MODEL !== env.FALLBACK_MODEL ? `; helpers: ${env.FALLBACK_HELPER_MODEL}` : ""})`
        : "not configured",
      rateLimited: limited,
      quota: [...this.quota].map(([model, q]) => ({
        model,
        requestsLeftToday: this.requestsLeft(model),
        requestsPerDay: q.limitRequests ?? null,
        tokensLeftThisMinute: q.remainingTokens ?? null,
        updatedAt: new Date(q.updatedAt).toISOString(),
      })),
    };
  }

  /** Requests left today for a Groq model (null = unknown). Assumes the full limit after the reset time. */
  private requestsLeft(model: string): number | null {
    const q = this.quota.get(model);
    if (!q || q.remainingRequests === undefined) return null;
    if (q.requestsResetAt && Date.now() > q.requestsResetAt && q.limitRequests !== undefined) return q.limitRequests;
    return q.remainingRequests;
  }

  private track(target: Target, headers: Headers) {
    if (target.kind !== "groq") return;
    const num = (k: string) => {
      const v = headers.get(k);
      return v === null || v === "" || Number.isNaN(Number(v)) ? undefined : Number(v);
    };
    const reset = durationMs(headers.get("x-ratelimit-reset-requests"));
    const q: Quota = {
      limitRequests: num("x-ratelimit-limit-requests"),
      remainingRequests: num("x-ratelimit-remaining-requests"),
      requestsResetAt: reset !== undefined ? Date.now() + reset : undefined,
      limitTokens: num("x-ratelimit-limit-tokens"),
      remainingTokens: num("x-ratelimit-remaining-tokens"),
      updatedAt: Date.now(),
    };
    this.quota.set(target.model, q);
    // Out of requests for today: skip it until the reset instead of failing a request first.
    if (q.remainingRequests === 0 && q.requestsResetAt) this.limitedUntil.set(label(target), q.requestsResetAt);
  }

  /** Few requests left today: keep them for answers. */
  private isLow(model: string) {
    const left = this.requestsLeft(model);
    return left !== null && left <= env.HELPER_RESERVE;
  }

  private getClient(): Groq {
    if (!env.GROQ_API_KEY) throw Object.assign(new Error("GROQ_API_KEY is not set"), { status: 401 });
    if (!this.client) this.client = new Groq({ apiKey: env.GROQ_API_KEY, maxRetries: 0, timeout: 120_000 });
    return this.client;
  }

  private getBackup(): OpenAI {
    if (!this.backup) {
      this.backup = new OpenAI({
        baseURL: env.FALLBACK_API_URL,
        apiKey: env.FALLBACK_API_KEY || "none", // Ollama needs no key
        maxRetries: 0,
        timeout: BACKUP_TIMEOUT_MS,
      });
    }
    return this.backup;
  }

  /**
   * Groq: the requested model, then GROQ_FALLBACK_MODEL (comma-separated). Then the backup
   * provider. Targets known to be rate-limited are skipped.
   */
  private chain(opts: ChatOptions, messages: ChatMessage[]): Target[] {
    if (opts.task === "helper" && !opts.noFallback) return this.helperChain(opts);
    const primary = opts.model ?? env.GROQ_MODEL;
    const groqModels = env.GROQ_API_KEY
      ? opts.noFallback
        ? [primary]
        : [...new Set([primary, ...env.GROQ_FALLBACK_MODEL.split(",").map((m) => m.trim()).filter(Boolean)])]
      : [];
    const all: Target[] = groqModels.map((model) => ({ kind: "groq", model }));
    // The backup gets image requests only when its model can see images.
    if (this.hasBackup() && (!hasImages(messages) || env.FALLBACK_VISION)) {
      all.push({ kind: "backup", model: env.FALLBACK_MODEL });
      // Then the backup's helper model: when the main backup model is down or overloaded, a smaller one still answers.
      if (env.FALLBACK_HELPER_MODEL && env.FALLBACK_HELPER_MODEL !== env.FALLBACK_MODEL) all.push({ kind: "backup", model: env.FALLBACK_HELPER_MODEL });
    }

    const available = all.filter((t) => (this.limitedUntil.get(label(t)) ?? 0) <= Date.now());
    if (available.length) return available;
    // All limited: try the one that frees up first (the 429 explains it if it is still limited).
    const soonest = [...all].sort((a, b) => (this.limitedUntil.get(label(a)) ?? 0) - (this.limitedUntil.get(label(b)) ?? 0));
    return soonest.slice(0, 1);
  }

  /**
   * Helpers: the helper model while it has quota to spare, then the backup provider, then other
   * Groq models with quota to spare; models low on quota only as a last resort.
   */
  private helperChain(opts: ChatOptions): Target[] {
    const groq = env.GROQ_API_KEY
      ? [...new Set([opts.model || env.QUERY_REWRITE_MODEL || env.GROQ_MODEL, ...env.GROQ_FALLBACK_MODEL.split(",").map((m) => m.trim()), env.GROQ_MODEL].filter(Boolean))]
      : [];
    const [first, ...others] = groq;
    const ok = (m: string) => !this.isLow(m);
    const order: Target[] = [
      ...(first && ok(first) ? [{ kind: "groq" as const, model: first }] : []),
      ...(this.hasBackup() ? [{ kind: "backup" as const, model: env.FALLBACK_HELPER_MODEL || env.FALLBACK_MODEL }] : []),
      ...others.filter(ok).map((model) => ({ kind: "groq" as const, model })),
      ...groq.filter((m) => !ok(m)).map((model) => ({ kind: "groq" as const, model })),
    ];
    const available = order.filter((t) => (this.limitedUntil.get(label(t)) ?? 0) <= Date.now());
    return available.length ? available : order.slice(0, 1);
  }

  /** Request params: browser_search only for Groq gpt-oss models; otherwise a "no web search" note if search was wanted. */
  private params(target: Target, messages: ChatMessage[], opts: ChatOptions, web: boolean) {
    const wantsWeb = opts.webSearch ?? env.GROQ_WEB_SEARCH;
    const useWeb = web && wantsWeb && supportsWebSearch(target);
    const withNote = wantsWeb && !useWeb ? [NO_SEARCH_NOTE, ...messages] : messages;
    const msgs = target.kind === "backup" ? oneSystemMessage(withNote) : withNote;
    const maxTokens = opts.maxTokens ?? 2048;
    return {
      model: target.model,
      messages: msgs,
      temperature: opts.temperature ?? 0.3,
      // Backup models often "think" inside the same token budget: give them more room.
      max_tokens: target.kind === "backup" ? Math.max(maxTokens * 2, 4096) : maxTokens,
      ...(useWeb ? { tools: [{ type: "browser_search" }] } : {}),
    };
  }

  private async create(target: Target, messages: ChatMessage[], opts: ChatOptions, web: boolean, stream: boolean): Promise<unknown> {
    const params = { ...this.params(target, messages, opts, web), stream };
    if (target.kind === "backup") {
      return this.getBackup().chat.completions.create(params as unknown as OpenAI.Chat.ChatCompletionCreateParams);
    }
    const { data, response } = await this.getClient().chat.completions.create(params as unknown as GroqParams).withResponse();
    this.track(target, response.headers);
    return data;
  }

  /**
   * Tries each target in the chain. Per Groq model: on a malformed tool call, retry once,
   * then once more without web search. On 429, remember the limit and move on; network
   * errors and 5xx get one retry, then move on.
   */
  private async run<T>(opts: ChatOptions, messages: ChatMessage[], call: (target: Target, web: boolean) => Promise<T>): Promise<T> {
    let lastErr: unknown;
    // The SDKs' own retries are off (they would wait out a 429); we switch to the next target instead.
    for (const target of this.chain(opts, messages)) {
      const name = label(target);
      let transientRetried = false;
      const attempts = supportsWebSearch(target) ? [true, true, false] : [false];
      for (const web of attempts) {
        try {
          const result = await call(target, web);
          if (target.kind === "backup") console.log(`[ai] answered by ${name}`);
          return result;
        } catch (err) {
          lastErr = err;
          if (isTimeout(err)) {
            // No answer in time: skip this model for a few minutes instead of making the user wait again.
            this.limitedUntil.set(name, Date.now() + 5 * 60_000);
            console.warn(`[ai] ${name} did not answer in time, skipping it for 5 min`);
            break; // next target
          }
          if (isTransient(err) && !transientRetried) {
            transientRetried = true;
            console.warn(`[ai] ${name}: ${(err as Error).message}, retrying once`);
            await new Promise((r) => setTimeout(r, 800));
            try {
              return await call(target, web);
            } catch (err2) {
              lastErr = err2;
              if (isTransient(err2)) break; // next target
              err = err2;
            }
          }
          if (isFailedGeneration(err)) {
            console.warn(`[ai] ${name} produced a malformed tool call${web ? ", retrying" : ""}`);
            continue;
          }
          if (isRateLimit(err)) {
            const wait = retryAfterMs(err);
            this.limitedUntil.set(name, Date.now() + wait);
            console.warn(`[ai] ${name} rate-limited for ~${Math.round(wait / 1000)}s, trying next`);
            break; // next target
          }
          if (isProviderDown(err)) {
            this.limitedUntil.set(name, Date.now() + 5 * 60_000);
            console.warn(`[ai] ${name} unavailable (${(err as Error).message}), skipping for 5 min`);
            break; // next target
          }
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}) {
    const completion = (await this.run(opts, messages, (t, web) => this.create(t, messages, opts, web, false))) as Completion;
    return {
      content: completion.choices[0]?.message?.content ?? "",
      usage: completion.usage ?? undefined,
      model: completion.model,
    };
  }

  async *chatStream(messages: ChatMessage[], opts: ChatOptions = {}) {
    let yielded = false;
    try {
      const stream = (await this.run(opts, messages, (t, web) => this.create(t, messages, opts, web, true))) as AsyncIterable<Chunk>;
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta?.content;
        if (delta) {
          yielded = true;
          yield delta;
        }
      }
    } catch (err) {
      // Errors such as a malformed tool call or a rate limit can arrive mid-stream: if nothing
      // was shown yet, fall back to a normal request (which tries the other models).
      if (yielded || !(isFailedGeneration(err) || isRateLimit(err))) throw err;
      if (isRateLimit(err)) console.warn("[ai] rate-limited while streaming, retrying without streaming");
      const reply = await this.chat(messages, opts);
      yield reply.content;
    }
  }
}

export const groqProvider = new GroqProvider();
