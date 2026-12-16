import type { DocDates } from "./doc-age";
import { FAQ_MIME } from "../../modules/knowledge-base/faq-const";
import { prisma } from "../../lib/prisma";
import { bytesToVector } from "../embeddings/embedding.service";
import { KeywordIndex, hybridRank, isJunkChunk } from "./keyword";
import { rerank } from "./reranker";
import { env } from "../../config/env";

interface Entry {
  chunkId: number | string; // number for knowledge-base chunks, "<file id>:<n>" for chat files
  documentId: number | string;
  fileName: string;
  page: number | null;
  content: string;
  vector: Float32Array;
  /** Knowledge-base documents: version and dates, for the "may be outdated" warning */
  dates?: DocDates;
}

/**
 * Embeddings live in SQL Server (document_chunks.embedding); this keeps an
 * in-memory copy per knowledge base for fast cosine search. Fine for tens of
 * thousands of chunks; swap for a vector DB if you outgrow it.
 */
const cache = new Map<number, { entries: Entry[]; index: KeywordIndex }>();

export function invalidateKnowledgeBase(knowledgeBaseId: number | null | undefined) {
  if (knowledgeBaseId) cache.delete(knowledgeBaseId);
}

async function load(knowledgeBaseId: number) {
  const cached = cache.get(knowledgeBaseId);
  if (cached) return cached;

  const rows = await prisma.documentChunk.findMany({
    where: { embedding: { not: null }, document: { knowledgeBaseId, status: "INDEXED" } },
    select: {
      id: true, documentId: true, content: true, pageNumber: true, embedding: true,
      document: { select: { originalName: true, mimeType: true, version: true, effectiveDate: true, validUntil: true } },
    },
  });

  // Skip header/footer-only and table-of-contents chunks (unless that is all there is).
  // (FAQ answers written in the app are short on purpose: never skipped.)
  const useful = rows.filter((r) => r.document.mimeType === FAQ_MIME || !isJunkChunk(r.content));
  const entries = (useful.length ? useful : rows).map((r) => ({
    chunkId: r.id,
    documentId: r.documentId,
    fileName: r.document.originalName,
    page: r.pageNumber,
    content: r.content,
    vector: bytesToVector(r.embedding!),
    dates: r.document,
  }));
  const loaded = { entries, index: new KeywordIndex(entries.map((e) => `${e.fileName}\n${e.content}`)) };
  cache.set(knowledgeBaseId, loaded);
  return loaded;
}

export interface SearchHit extends Omit<Entry, "vector"> {
  score: number;
}

/**
 * Hybrid search: meaning (cosine over embeddings, best over all query vectors) plus
 * exact keywords (BM25 over the query texts). See hybridRank.
 */
export async function search(
  knowledgeBaseId: number,
  queries: { text: string; vector: Float32Array }[],
  topK: number,
  minScore: number,
): Promise<SearchHit[]> {
  const { entries, index } = await load(knowledgeBaseId);
  if (!entries.length || !queries.length) return [];
  const vec = entries.map((e) => {
    let best = -1;
    for (const q of queries) {
      let dot = 0;
      for (let i = 0; i < e.vector.length; i++) dot += e.vector[i] * q.vector[i]; // vectors are normalized
      if (dot > best) best = dot;
    }
    return best;
  });
  const kw = index.scoreMany(queries.map((q) => q.text));
  const candidates = hybridRank(vec, kw, env.RERANK_MODEL ? Math.max(topK, env.RERANK_CANDIDATES) : topK, minScore).map((i) => {
    const { vector: _v, ...rest } = entries[i];
    return { ...rest, score: vec[i] };
  });
  // The last query is the English standalone rewrite when there is one: the best one to read with.
  return rerank(queries[queries.length - 1].text, candidates, topK);
}
