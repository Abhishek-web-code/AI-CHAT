import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { AppError } from "../../middlewares/error.middleware";
import { chunkSections } from "../../ai/rag/chunker";
import { embedPassages, embedQuery } from "../../ai/embeddings/embedding.service";
import { extractWithOcr } from "../../ai/ocr/vision-ocr";
import type { SearchHit } from "../../ai/rag/vector-store";
import { KeywordIndex, hybridRank, isJunkChunk } from "../../ai/rag/keyword";
import { rerank } from "../../ai/rag/reranker";

export interface DocumentAttachment {
  kind: "document";
  id: string;
  name: string;
  file: string; // original file, "<id>.<ext>"
  mimeType: string;
  size: number;
  chunks: number;
  chars: number;
  pages: number | null;
  ocr: boolean;
}

interface StoredDoc {
  meta: DocumentAttachment;
  chunks: { content: string; page: number | null; vector: number[] }[];
}

/** Below this many characters (all attached files together) the full text goes to the model. */
const FULL_TEXT_BUDGET = 12_000;
const TOP_K = 8;
const ID_RE = /^[0-9a-f-]{36}$/;

const dirFor = (sessionId: number) => path.resolve(env.UPLOAD_DIR, "chat", String(sessionId));
const cache = new Map<string, StoredDoc>();

/** Extracts, chunks and embeds an uploaded file so it can be used in this chat. */
export async function processChatDocument(sessionId: number, file: Express.Multer.File): Promise<DocumentAttachment> {
  const id = crypto.randomUUID();
  const ext = path.extname(file.originalname).toLowerCase();
  const dir = dirFor(sessionId);
  await fs.mkdir(dir, { recursive: true });
  const stored = path.join(dir, id + ext);
  await fs.rename(file.path, stored).catch(async () => {
    await fs.copyFile(file.path, stored);
    await fs.rm(file.path, { force: true });
  });

  try {
    const { sections, ocr } = await extractWithOcr(stored, file.originalname);
    const chunks = chunkSections(sections);
    if (!chunks.length) {
      throw new AppError(422, `No readable text found in "${file.originalname}". If it is a photo or scan, attach it as an image instead.`);
    }
    const vectors = await embedPassages(chunks.map((c) => c.content));
    const pages = sections.some((s) => s.page) ? Math.max(...sections.map((s) => s.page ?? 0)) : null;

    const meta: DocumentAttachment = {
      kind: "document",
      id,
      name: file.originalname,
      file: id + ext,
      mimeType: file.mimetype,
      size: file.size,
      chunks: chunks.length,
      chars: chunks.reduce((n, c) => n + c.content.length, 0),
      pages,
      ocr,
    };
    const doc: StoredDoc = {
      meta,
      chunks: chunks.map((c, i) => ({ content: c.content, page: c.page ?? null, vector: Array.from(vectors[i]) })),
    };
    await fs.writeFile(path.join(dir, id + ".json"), JSON.stringify(doc));
    cache.set(sessionId + "/" + id, doc);
    return meta;
  } catch (err) {
    await fs.rm(stored, { force: true });
    throw err;
  }
}

async function load(sessionId: number, id: string): Promise<StoredDoc | null> {
  if (!ID_RE.test(id)) return null;
  const key = sessionId + "/" + id;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const doc = JSON.parse(await fs.readFile(path.join(dirFor(sessionId), id + ".json"), "utf8")) as StoredDoc;
    cache.set(key, doc);
    return doc;
  } catch {
    return null;
  }
}

/** Resolves ids sent with a message into attachment records (must belong to this chat). */
export async function resolveDocuments(sessionId: number, ids: string[]): Promise<DocumentAttachment[]> {
  const out: DocumentAttachment[] = [];
  for (const id of ids) {
    const doc = await load(sessionId, id);
    if (!doc) throw new AppError(400, "Attached file not found. Please attach it again.");
    out.push(doc.meta);
  }
  return out;
}

/**
 * Picks the context to send for the attached files: everything if small,
 * otherwise the chunks most similar to the question(s).
 */
export async function retrieveFromDocuments(sessionId: number, docs: DocumentAttachment[], queries: string[]): Promise<SearchHit[]> {
  const loaded = (await Promise.all(docs.map((d) => load(sessionId, d.id)))).filter((d): d is StoredDoc => Boolean(d));
  const all = loaded.flatMap((d) =>
    d.chunks.map((c, i) => ({ chunkId: `${d.meta.id}:${i}`, documentId: d.meta.id, fileName: d.meta.name, page: c.page, content: c.content, vector: c.vector })),
  );
  if (!all.length) return [];

  const total = all.reduce((n, c) => n + c.content.length, 0);
  if (total <= FULL_TEXT_BUDGET) return all.map(({ vector: _v, ...c }) => ({ ...c, score: 1 }));

  if (!queries.length) {
    // No question (e.g. "summarize"): take chunks spread evenly over the whole file(s), in order.
    const avg = total / all.length;
    const n = Math.max(1, Math.floor(FULL_TEXT_BUDGET / avg));
    const step = all.length / n;
    return Array.from({ length: Math.min(n, all.length) }, (_, k) => all[Math.floor(k * step)]).map(({ vector: _v, ...c }) => ({ ...c, score: 1 }));
  }

  // Skip header/footer-only and table-of-contents chunks (unless that is all there is).
  const useful = all.filter((c) => !isJunkChunk(c.content));
  if (useful.length) all.splice(0, all.length, ...useful);

  const qv = await Promise.all(queries.map((q) => embedQuery(q)));
  const vec = all.map(({ vector }) => {
    let best = -1;
    for (const q of qv) {
      let dot = 0;
      for (let i = 0; i < q.length; i++) dot += q[i] * vector[i];
      best = Math.max(best, dot);
    }
    return best;
  });
  // Hybrid: best by meaning plus exact keyword matches (names, numbers, codes).
  const kw = new KeywordIndex(all.map((c) => c.content)).scoreMany(queries);
  const candidates = hybridRank(vec, kw, env.RERANK_MODEL ? Math.max(TOP_K, env.RERANK_CANDIDATES) : TOP_K, -1).map((i) => {
    const { vector: _v, ...c } = all[i];
    return { ...c, score: vec[i] };
  });
  return rerank(queries[queries.length - 1], candidates, TOP_K);
}
