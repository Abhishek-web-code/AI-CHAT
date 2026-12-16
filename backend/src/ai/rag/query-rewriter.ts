import { env } from "../../config/env";
import { groqProvider, type ChatMessage } from "../providers/groq.provider";
import { TtlCache, hashKey } from "../../utils/ttl-cache";

const cache = new TtlCache<string>(10 * 60_000);

/**
 * Turns the latest user message (+ recent history) into a standalone English
 * search query. Helps with Hindi/Hinglish questions over English documents and
 * with follow-ups like "aur uska?". Returns null if disabled or on failure.
 */
export async function rewriteQuery(history: { role: string; content: string }[], question: string): Promise<string | null> {
  if (!env.QUERY_REWRITE_MODEL) return null;

  const recent = history.slice(-4).map((m) => `${m.role}: ${m.content.slice(0, 500)}`).join("\n");
  const key = hashKey(recent, question);
  const cached = cache.get(key);
  if (cached) return cached;
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "Rewrite the user's latest question as ONE standalone search query in English for searching company documents. " +
        "Resolve pronouns and follow-ups using the conversation. Keep names, numbers and key terms. " +
        "Output only the query, nothing else.",
    },
    { role: "user", content: `Conversation:\n${recent || "(none)"}\n\nLatest question: ${question}` },
  ];

  try {
    const r = await groqProvider.chat(messages, { model: env.QUERY_REWRITE_MODEL, task: "helper", webSearch: false, temperature: 0, maxTokens: 400 });
    const q = r.content.trim().replace(/^["']|["']$/g, "").split("\n")[0].trim();
    if (q) cache.set(key, q);
    return q || null;
  } catch (err) {
    console.warn("[rag] query rewrite failed:", (err as Error).message);
    return null;
  }
}
