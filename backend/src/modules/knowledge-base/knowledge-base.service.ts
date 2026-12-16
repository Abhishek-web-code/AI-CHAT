import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { fetchPublic, UrlFetchError } from "../../utils/url-fetch";
import { htmlTitle } from "../../utils/text-extractor";
import { docAge } from "../../ai/rag/doc-age";
import { FAQ_MIME, faqDocument } from "./faq";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { invalidateKnowledgeBase } from "../../ai/rag/vector-store";
import { enqueueDocument } from "../documents/document.processor";

type Actor = { id: number; role: string };

const canManage = (actor: Actor, ownerId: number) => actor.role === "ADMIN" || actor.id === ownerId;

export const VISIBILITIES = ["all", "restricted"] as const;

/**
 * Who can see and chat with a knowledge base:
 * visibility "all" = every user; "restricted" = its owner, admins and the users added as members.
 * Only the owner or an ADMIN can change it.
 */
export function visibleWhere(actor: Actor) {
  if (actor.role === "ADMIN") return {};
  return { OR: [{ visibility: "all" }, { ownerId: actor.id }, { members: { some: { userId: actor.id } } }] };
}

export async function list(actor: Actor) {
  const kbs = await prisma.knowledgeBase.findMany({
    where: visibleWhere(actor),
    orderBy: { createdAt: "desc" },
    include: {
      owner: { select: { name: true, email: true } },
      _count: { select: { documents: { where: { mimeType: { not: FAQ_MIME } } }, members: true, faqs: true } },
    },
  });
  return kbs.map(({ _count, ...kb }) => ({ ...kb, documentCount: _count.documents, memberCount: _count.members, faqCount: _count.faqs }));
}

/** A knowledge base the user may see; 404 (not 403) for one they may not, so its name does not leak. */
export async function get(actor: Actor, id: number) {
  const kb = await prisma.knowledgeBase.findFirst({ where: { id, ...visibleWhere(actor) } });
  if (!kb) throw new AppError(404, "Knowledge base not found");
  return kb;
}

/** For the chatbot: may this user chat with this knowledge base? */
export async function canUse(userId: number, kbId: number) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!user) return false;
  return Boolean(await prisma.knowledgeBase.findFirst({ where: { id: kbId, ...visibleWhere(user) }, select: { id: true } }));
}

export async function getManageable(actor: Actor, id: number) {
  const kb = await get(actor, id);
  if (!canManage(actor, kb.ownerId)) throw new AppError(403, "Only the owner or an admin can change this knowledge base");
  return kb;
}

export function create(actor: Actor, name: string, description?: string) {
  return prisma.knowledgeBase.create({ data: { name, description, ownerId: actor.id } });
}

export async function update(actor: Actor, id: number, data: { name?: string; description?: string }) {
  await getManageable(actor, id);
  return prisma.knowledgeBase.update({ where: { id }, data });
}

/** Visibility, members and the users who can be added (owner/admin only). */
export async function getAccess(actor: Actor, id: number) {
  const kb = await getManageable(actor, id);
  const [members, users] = await Promise.all([
    prisma.kbMember.findMany({ where: { knowledgeBaseId: id }, select: { userId: true } }),
    prisma.user.findMany({
      where: { isActive: true },
      orderBy: { email: "asc" },
      select: { id: true, name: true, email: true, role: true },
    }),
  ]);
  return { visibility: kb.visibility, ownerId: kb.ownerId, memberIds: members.map((m) => m.userId), users };
}

export async function setAccess(actor: Actor, id: number, data: { visibility: string; memberIds: number[] }) {
  await getManageable(actor, id);
  const ids = [...new Set(data.memberIds)];
  if (ids.length) {
    const found = await prisma.user.count({ where: { id: { in: ids } } });
    if (found !== ids.length) throw new AppError(400, "One or more users do not exist");
  }
  await prisma.$transaction([
    prisma.knowledgeBase.update({ where: { id }, data: { visibility: data.visibility } }),
    prisma.kbMember.deleteMany({ where: { knowledgeBaseId: id } }),
    ...(ids.length ? [prisma.kbMember.createMany({ data: ids.map((userId) => ({ knowledgeBaseId: id, userId })) })] : []),
  ]);
  return getAccess(actor, id);
}

export async function remove(actor: Actor, id: number) {
  await getManageable(actor, id);
  const docs = await prisma.document.findMany({ where: { knowledgeBaseId: id }, select: { storagePath: true } });

  await prisma.$transaction([
    prisma.chatSession.updateMany({ where: { knowledgeBaseId: id }, data: { knowledgeBaseId: null } }),
    prisma.document.deleteMany({ where: { knowledgeBaseId: id } }), // chunks cascade
    prisma.kbMember.deleteMany({ where: { knowledgeBaseId: id } }),
    prisma.knowledgeBase.delete({ where: { id } }),
  ]);

  await Promise.all(docs.filter((d) => d.storagePath).map((d) => fs.rm(d.storagePath, { force: true })));
  invalidateKnowledgeBase(id);
}

export async function listDocuments(actor: Actor, id: number) {
  await get(actor, id);
  const docs = await prisma.document.findMany({
    where: { knowledgeBaseId: id, mimeType: { not: FAQ_MIME } }, // FAQs: see listFaqs
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { chunks: true } } },
  });
  return docs.map(({ _count, storagePath: _p, ...d }) => ({ ...d, chunkCount: _count.chunks, age: docAge(d) }));
}

export async function addDocuments(actor: Actor, id: number, files: Express.Multer.File[]) {
  try {
    await getManageable(actor, id);
  } catch (err) {
    await Promise.all(files.map((f) => fs.rm(f.path, { force: true })));
    throw err;
  }
  if (!files.length) throw new AppError(400, "No files uploaded (form field name: files)");

  const created = [];
  for (const f of files) {
    const doc = await prisma.document.create({
      data: {
        fileName: f.filename,
        originalName: f.originalname,
        mimeType: f.mimetype,
        sizeBytes: f.size,
        storagePath: f.path,
        uploadedById: actor.id,
        knowledgeBaseId: id,
      },
    });
    enqueueDocument(doc.id);
    const { storagePath: _p, ...rest } = doc;
    created.push(rest);
  }
  return created;
}

// ---- FAQs written in the app ----
const faqFields = { id: true, question: true, answer: true, createdAt: true, updatedAt: true, createdBy: { select: { name: true, email: true } } };

export async function listFaqs(actor: Actor, id: number) {
  await get(actor, id);
  const [items, doc] = await Promise.all([
    prisma.kbFaq.findMany({ where: { knowledgeBaseId: id }, orderBy: { id: "desc" }, select: faqFields }),
    prisma.document.findFirst({ where: { knowledgeBaseId: id, mimeType: FAQ_MIME }, select: { status: true, error: true } }),
  ]);
  return { status: doc?.status ?? (items.length ? "UPLOADED" : null), error: doc?.error ?? null, items };
}

/** Re-indexes the FAQ document in the background (same queue as files). */
async function reindexFaqs(kbId: number, userId: number) {
  const doc = await faqDocument(kbId, userId);
  await prisma.document.update({ where: { id: doc.id }, data: { status: "UPLOADED", error: null } });
  enqueueDocument(doc.id);
}

export async function addFaq(actor: Actor, id: number, data: { question: string; answer: string }) {
  await getManageable(actor, id);
  const dup = await prisma.kbFaq.findFirst({ where: { knowledgeBaseId: id, question: data.question }, select: { id: true } });
  if (dup) throw new AppError(409, "This question is already in the FAQ: edit it instead");
  const faq = await prisma.kbFaq.create({ data: { ...data, knowledgeBaseId: id, createdById: actor.id }, select: faqFields });
  await reindexFaqs(id, actor.id);
  return faq;
}

async function getFaq(actor: Actor, kbId: number, faqId: number) {
  await getManageable(actor, kbId);
  const faq = await prisma.kbFaq.findFirst({ where: { id: faqId, knowledgeBaseId: kbId } });
  if (!faq) throw new AppError(404, "FAQ not found");
  return faq;
}

export async function updateFaq(actor: Actor, kbId: number, faqId: number, data: { question?: string; answer?: string }) {
  await getFaq(actor, kbId, faqId);
  const faq = await prisma.kbFaq.update({ where: { id: faqId }, data, select: faqFields });
  await reindexFaqs(kbId, actor.id);
  return faq;
}

export async function removeFaq(actor: Actor, kbId: number, faqId: number) {
  await getFaq(actor, kbId, faqId);
  await prisma.kbFaq.delete({ where: { id: faqId } });
  await reindexFaqs(kbId, actor.id); // deletes the FAQ document when it was the last one
}

// ---- Website / URL import ----
const URL_UA = "AI-Training-Platform/1.0 (knowledge base import)";

/** Downloads a page (HTML, PDF or plain text) and writes it to the upload folder. */
export async function download(url: string) {
  let page;
  try {
    page = await fetchPublic(url, { maxBytes: env.MAX_UPLOAD_MB * 1024 * 1024, userAgent: URL_UA });
  } catch (err) {
    if (err instanceof UrlFetchError) throw new AppError(400, err.message);
    throw err;
  }
  const type = page.contentType.toLowerCase();
  const ext = /pdf/.test(type) ? ".pdf" : /html|xhtml/.test(type) ? ".html" : /text\/plain|text\/markdown|text\/csv/.test(type) ? ".txt" : "";
  if (!ext) throw new AppError(400, `This link is not a web page, PDF or text file (${type.split(";")[0] || "unknown type"}).`);

  const u = new URL(page.url);
  const fallback = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || u.hostname);
  const title = ext === ".html" ? htmlTitle(page.body.toString("utf8")) : "";
  const base = (title || fallback).replace(/\.(pdf|html?|txt)$/i, "").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 150) || u.hostname;

  const dir = path.resolve(env.UPLOAD_DIR);
  await fs.mkdir(dir, { recursive: true });
  const fileName = crypto.randomUUID() + ext;
  const storagePath = path.join(dir, fileName);
  await fs.writeFile(storagePath, page.body);
  const mimeType = ext === ".pdf" ? "application/pdf" : ext === ".html" ? "text/html" : "text/plain";
  return { finalUrl: page.url, fileName, storagePath, originalName: base + ext, mimeType, sizeBytes: page.body.length };
}

export async function addUrl(actor: Actor, id: number, url: string) {
  await getManageable(actor, id);
  const existing = await prisma.document.findFirst({ where: { knowledgeBaseId: id, sourceUrl: url.trim() }, select: { id: true } });
  if (existing) throw new AppError(409, "This link is already in the knowledge base. Use Refresh on it to download it again.");
  return saveWebPage(actor, id, url.trim(), await download(url));
}

/** Stores a downloaded page as a knowledge-base document and queues it for indexing. */
export async function saveWebPage(actor: Actor, kbId: number, sourceUrl: string, file: Awaited<ReturnType<typeof download>>) {
  const doc = await prisma.document.create({
    data: {
      fileName: file.fileName,
      originalName: file.originalName,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      storagePath: file.storagePath,
      sourceUrl,
      uploadedById: actor.id,
      knowledgeBaseId: kbId,
    },
  });
  enqueueDocument(doc.id);
  const { storagePath: _p, ...rest } = doc;
  return rest;
}

/** Version label and dates of a knowledge-base document (owner or admin). null clears a value. */
export async function updateDocument(
  actor: Actor,
  documentId: number,
  data: { version?: string | null; effectiveDate?: Date | null; validUntil?: Date | null },
) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc || !doc.knowledgeBaseId) throw new AppError(404, "Document not found");
  await getManageable(actor, doc.knowledgeBaseId);
  const next = { ...doc, ...data };
  if (next.effectiveDate && next.validUntil && next.validUntil < next.effectiveDate)
    throw new AppError(400, "“Valid until” cannot be before the effective date");
  const updated = await prisma.document.update({ where: { id: documentId }, data });
  invalidateKnowledgeBase(doc.knowledgeBaseId);
  const { storagePath: _p, ...rest } = updated;
  return { ...rest, age: docAge(updated) };
}

export async function removeDocument(actor: Actor, documentId: number) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc) throw new AppError(404, "Document not found");
  if (doc.knowledgeBaseId) await getManageable(actor, doc.knowledgeBaseId);
  else if (!canManage(actor, doc.uploadedById)) throw new AppError(403, "Forbidden");
  if (doc.mimeType === FAQ_MIME) throw new AppError(400, "This is the knowledge base's FAQ list: delete its questions instead");

  await prisma.document.delete({ where: { id: documentId } });
  await fs.rm(doc.storagePath, { force: true });
  invalidateKnowledgeBase(doc.knowledgeBaseId);
}

export async function reprocessDocument(actor: Actor, documentId: number) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc) throw new AppError(404, "Document not found");
  if (doc.knowledgeBaseId) await getManageable(actor, doc.knowledgeBaseId);
  else if (!canManage(actor, doc.uploadedById)) throw new AppError(403, "Forbidden");

  // A page imported from a website is downloaded again, so the knowledge base gets its latest text.
  if (doc.sourceUrl) {
    const file = await download(doc.sourceUrl);
    await prisma.document.update({
      where: { id: documentId },
      data: { fileName: file.fileName, storagePath: file.storagePath, originalName: file.originalName, mimeType: file.mimeType, sizeBytes: file.sizeBytes },
    });
    if (file.storagePath !== doc.storagePath) await fs.rm(doc.storagePath, { force: true });
  }
  await prisma.document.update({ where: { id: documentId }, data: { status: "UPLOADED", error: null } });
  enqueueDocument(documentId);
}
