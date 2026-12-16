import { env } from "../../config/env";
import { TtlCache, hashKey } from "../../utils/ttl-cache";
import type { Source } from "../../ai/rag/retriever";

/**
 * Answer cache: when the same standalone question is asked again (same words after
 * normalising, same numbers, same language, same knowledge base and documents, same day),
 * the stored answer is returned without any AI call. Saves quota and answers instantly.
 *
 * Not cached: follow-ups ("aur uska?"), chats with files or images, answers that could not find
 * the answer. Answers built on web results live 30 minutes (news changes); others
 * ANSWER_CACHE_HOURS. Verified-answer changes clear the cache; 👎 removes that answer.
 */

export interface CachedAnswer {
  content: string;
  sources: Source[];
  news?: boolean;
}

const WEB_TTL_MS = 30 * 60_000;
const cache = new TtlCache<CachedAnswer>(env.ANSWER_CACHE_HOURS * 3_600_000, 1000);
/** assistant message id -> cache key, so 👎 can remove a bad answer */
const byMessage = new Map<number, string>();

const FOLLOW_UP =
  /\b(isko|isse|iska|iski|iske|uska|uski|uske|unka|unki|unke|inka|ye|yeh|woh|wo|this|that|these|those|it|its|they|them|he|she|his|her|him|aur|also|again|phir|dobara|same|above|upar|previous|pichla|pichle|convert|translate|more|detail|explain)\b/i;

/** True when the question can be understood without the chat before it. */
/** Live things (scores, weather, markets) change by the minute: never answered from the cache. */
const LIVE = /\b(live|score|scores|scorecard|runs?|wickets?|overs?|abhi|right now|currently|weather|mausam|temperature|stock|share price|sensex|nifty|traffic)\b/i;
export const isLive = (question: string) => LIVE.test(question);

export function isStandalone(question: string, hasHistory: boolean) {
  if (!hasHistory) return true;
  const words = question.trim().split(/\s+/).length;
  return words >= 5 && !FOLLOW_UP.test(question);
}

/** "What is the Casual-Leave policy??" -> "what is the casual leave policy" (digits kept as they are). */
export function normalizeQuestion(q: string) {
  return q
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}.%]+/gu, " ")
    .replace(/(?<!\d)\.|\.(?!\d)/g, " ") // keep decimal points only
    .replace(/\s+/g, " ")
    .trim();
}

export function cacheKey(parts: { question: string; lang: string; kbId: number | null; kbVersion: string; day: string }) {
  return hashKey(normalizeQuestion(parts.question), parts.lang, parts.kbId, parts.kbVersion, parts.day);
}

export function getAnswer(key: string) {
  return env.ANSWER_CACHE ? cache.get(key) : undefined;
}

const NOT_FOUND = /could ?n[o']t (find|verify|confirm)|couldn't|not sure|unable to (find|verify)|no information|pata nahi|nahi mil|nahin mil|जानकारी नहीं|नहीं मिल/i;

export function putAnswer(key: string, messageId: number, answer: CachedAnswer, usedWeb: boolean) {
  if (!env.ANSWER_CACHE || !answer.content.trim() || NOT_FOUND.test(answer.content)) return;
  cache.set(key, answer, usedWeb ? WEB_TTL_MS : undefined);
  byMessage.set(messageId, key);
  if (byMessage.size > 2000) byMessage.delete(byMessage.keys().next().value as number);
}

/** An answer served from the cache gets its own message id: a 👎 on it must find the entry too. */
export function linkMessage(messageId: number, key: string) {
  byMessage.set(messageId, key);
  if (byMessage.size > 2000) byMessage.delete(byMessage.keys().next().value as number);
}

/** A 👎 on an answer: do not serve it again. */
export function forgetMessage(messageId: number) {
  const key = byMessage.get(messageId);
  if (key) cache.delete(key);
}

/** Verified answers changed: cached answers may be out of date. */
export function clearAnswers() {
  cache.clear();
  byMessage.clear();
}

export function answerCacheStats() {
  return { enabled: env.ANSWER_CACHE, entries: cache.size, hits: cache.hits, misses: cache.misses };
}
