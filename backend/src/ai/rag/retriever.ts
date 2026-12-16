import { env } from "../../config/env";
import { embedQuery } from "../embeddings/embedding.service";
import { search, type SearchHit } from "./vector-store";
import { docAge } from "./doc-age";

export interface Source {
  n: number;
  /** Knowledge-base document or verified answer id (number); chat file id (string); "" for web */
  documentId: number | string;
  fileName: string;
  page: number | null;
  score: number;
  snippet: string;
  /** Set for web search results */
  url?: string;
  /** Thumbnail for a web/news result */
  image?: string;
  /** A verified answer that was used (always shown, no [n] needed) */
  verified?: boolean;
  /** The knowledge-base document has expired or is old */
  warning?: string;
}

/** Hybrid (meaning + keyword) search with each query; see vector-store search. */
export async function retrieve(knowledgeBaseId: number, queries: string | string[], topK = env.RAG_TOP_K) {
  const list = [...new Set((Array.isArray(queries) ? queries : [queries]).map((q) => q.trim()).filter(Boolean))];
  const embedded = await Promise.all(list.map(async (text) => ({ text, vector: await embedQuery(text) })));
  return search(knowledgeBaseId, embedded, topK, env.RAG_MIN_SCORE);
}

export function buildContext(hits: SearchHit[]): { context: string; sources: Source[] } {
  const ages = hits.map((h) => (h.dates ? docAge(h.dates) : null));
  const sources = hits.map((h, i) => ({
    n: i + 1,
    documentId: h.documentId,
    fileName: h.fileName,
    page: h.page,
    score: Number(h.score.toFixed(3)),
    snippet: h.content.slice(0, 240),
    ...(ages[i]?.warning ? { warning: ages[i]!.warning! } : {}),
  }));
  const context = hits
    .map((h, i) => {
      const age = ages[i];
      const tag = age?.status === "expired" ? `; EXPIRED, ${age.label}` : age?.status === "old" ? `; OLD, ${age.label}` : age?.label ? `; ${age.label}` : "";
      return `[${i + 1}] (${h.fileName}${h.page ? `, page ${h.page}` : ""}${tag})\n${h.content}`;
    })
    .join("\n\n---\n\n");
  return { context, sources };
}
