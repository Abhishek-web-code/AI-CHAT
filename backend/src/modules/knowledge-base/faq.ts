import { prisma } from "../../lib/prisma";
import { embedPassages, vectorToBytes } from "../../ai/embeddings/embedding.service";
import { invalidateKnowledgeBase } from "../../ai/rag/vector-store";
import { FAQ_MIME, FAQ_NAME } from "./faq-const";

export { FAQ_MIME, FAQ_NAME };

/*
 * FAQs written in the app live in kb_faqs. For search they are indexed as one document per knowledge base
 * ("FAQ", this MIME type, no file): one chunk per question, so retrieval, citations and the cache work as for files.
 */

export const faqText = (f: { question: string; answer: string }) => `Q: ${f.question.trim()}\nA: ${f.answer.trim()}`;

/** The knowledge base's FAQ document, created when missing. */
export async function faqDocument(knowledgeBaseId: number, userId: number) {
  const existing = await prisma.document.findFirst({ where: { knowledgeBaseId, mimeType: FAQ_MIME } });
  if (existing) return existing;
  return prisma.document.create({
    data: { fileName: "", originalName: FAQ_NAME, mimeType: FAQ_MIME, sizeBytes: 0, storagePath: "", uploadedById: userId, knowledgeBaseId },
  });
}

/** Rebuilds the FAQ document's chunks from kb_faqs (called through the document queue). */
export async function indexFaqs(documentId: number) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc?.knowledgeBaseId) return;
  const kbId = doc.knowledgeBaseId;
  const faqs = await prisma.kbFaq.findMany({ where: { knowledgeBaseId: kbId }, orderBy: { id: "asc" } });

  if (!faqs.length) {
    await prisma.document.delete({ where: { id: documentId } }); // chunks cascade
    invalidateKnowledgeBase(kbId);
    return;
  }
  await prisma.document.update({ where: { id: documentId }, data: { status: "PROCESSING", error: null } });
  try {
    const texts = faqs.map(faqText);
    const vectors = await embedPassages(texts);
    await prisma.$transaction(async (tx) => {
      await tx.documentChunk.deleteMany({ where: { documentId } });
      for (let i = 0; i < texts.length; i += 200) {
        await tx.documentChunk.createMany({
          data: texts.slice(i, i + 200).map((content, j) => ({
            documentId,
            chunkIndex: i + j,
            content,
            tokenCount: Math.ceil(content.length / 4),
            embedding: vectorToBytes(vectors[i + j]),
            vectorId: `faq:${faqs[i + j].id}`,
          })),
        });
      }
      await tx.document.update({
        where: { id: documentId },
        data: { status: "INDEXED", sizeBytes: texts.reduce((n, t) => n + Buffer.byteLength(t), 0) },
      });
    }, { timeout: 120_000 });
    console.log(`[faq] indexed ${faqs.length} question(s) for knowledge base ${kbId}`);
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[faq] failed for knowledge base ${kbId}:`, message);
    await prisma.document.update({ where: { id: documentId }, data: { status: "FAILED", error: message } });
  } finally {
    invalidateKnowledgeBase(kbId);
  }
}
