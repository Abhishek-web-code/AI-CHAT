import { prisma } from "../../lib/prisma";
import { chunkSections } from "../../ai/rag/chunker";
import { embedPassages, vectorToBytes } from "../../ai/embeddings/embedding.service";
import { invalidateKnowledgeBase } from "../../ai/rag/vector-store";
import { extractWithOcr } from "../../ai/ocr/vision-ocr";
import { FAQ_MIME, indexFaqs } from "../knowledge-base/faq";

// Process one document at a time so the embedding model isn't overloaded.
let queue: Promise<void> = Promise.resolve();

export function enqueueDocument(documentId: number) {
  queue = queue.then(() => processDocument(documentId)).catch(() => undefined);
}

async function processDocument(documentId: number) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc) return;
  if (doc.mimeType === FAQ_MIME) return indexFaqs(documentId);

  const t = Date.now();
  await prisma.document.update({ where: { id: documentId }, data: { status: "PROCESSING", error: null } });

  try {
    const { sections, ocr } = await extractWithOcr(doc.storagePath, doc.originalName);
    const chunks = chunkSections(sections);
    if (!chunks.length) throw new Error("No readable text found in this file.");
    if (ocr) console.log(`[documents] "${doc.originalName}" had no text layer; read ${sections.length} page(s) with OCR`);

    const vectors = await embedPassages(chunks.map((c) => c.content));

    await prisma.$transaction(async (tx) => {
      await tx.documentChunk.deleteMany({ where: { documentId } });
      // insert in batches to stay under SQL Server's 2100-parameter limit
      for (let i = 0; i < chunks.length; i += 200) {
        await tx.documentChunk.createMany({
          data: chunks.slice(i, i + 200).map((c, j) => ({
            documentId,
            chunkIndex: i + j,
            content: c.content,
            pageNumber: c.page ?? null,
            tokenCount: Math.ceil(c.content.length / 4),
            embedding: vectorToBytes(vectors[i + j]),
          })),
        });
      }
      await tx.document.update({ where: { id: documentId }, data: { status: "INDEXED" } });
    }, { timeout: 120_000 });

    console.log(`[documents] indexed "${doc.originalName}": ${chunks.length} chunks in ${Date.now() - t} ms`);
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[documents] failed "${doc.originalName}":`, message);
    await prisma.document.update({ where: { id: documentId }, data: { status: "FAILED", error: message } });
  } finally {
    invalidateKnowledgeBase(doc.knowledgeBaseId);
  }
}

/** Re-queue documents left unfinished by a server restart. */
export async function resumePendingDocuments() {
  const pending = await prisma.document.findMany({
    where: { status: { in: ["UPLOADED", "PROCESSING"] } },
    select: { id: true },
  });
  pending.forEach((d) => enqueueDocument(d.id));
  if (pending.length) console.log(`[documents] resuming ${pending.length} pending document(s)`);
}
