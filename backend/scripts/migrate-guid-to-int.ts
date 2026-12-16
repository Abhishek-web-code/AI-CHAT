/**
 * One-time migration: GUID ids -> INT IDENTITY ids (1, 2, 3 ...).
 *
 *   npx tsx scripts/migrate-guid-to-int.ts drop   <backup.json>   # drops the old tables (backup must exist)
 *   npx prisma db push --skip-generate                             # creates the new tables
 *   npx tsx scripts/migrate-guid-to-int.ts import <backup.json>   # copies the data with new ids
 *
 * The backup is the JSON written before the migration (embeddings as {$bytes: base64}).
 * Also renames uploads/chat/<old session guid> folders to uploads/chat/<new session id>
 * and rewrites ids inside chat_messages.sources.
 */
import fs from "fs";
import path from "path";
import { prisma } from "../src/lib/prisma";
import { env } from "../src/config/env";

type Row = Record<string, any>;
type Backup = Record<string, Row[]>;

const [mode, file] = process.argv.slice(2);
if (!["drop", "import"].includes(mode) || !file) {
  console.error("usage: migrate-guid-to-int.ts drop|import <backup.json>");
  process.exit(1);
}

const DATE_KEYS = new Set(["createdAt", "updatedAt", "startedAt", "finishedAt"]);
const backup: Backup = JSON.parse(fs.readFileSync(file, "utf8"), (k, v) => {
  if (v && typeof v === "object" && typeof v.$bytes === "string") return Buffer.from(v.$bytes, "base64");
  if (DATE_KEYS.has(k) && typeof v === "string") return new Date(v);
  return v;
});
const byDate = (rows: Row[]) => [...rows].sort((a, b) => a.createdAt - b.createdAt);
const omit = (r: Row, ...keys: string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));

async function drop() {
  // children first (foreign keys)
  for (const t of ["verified_answers", "chat_messages", "training_jobs", "chat_sessions", "document_chunks", "documents", "knowledge_bases", "ai_models", "users"]) {
    await prisma.$executeRawUnsafe(`IF OBJECT_ID('dbo.${t}', 'U') IS NOT NULL DROP TABLE dbo.${t}`);
    console.log("dropped", t);
  }
}

async function importAll() {
  const existing = await prisma.user.count();
  if (existing) throw new Error(`users table is not empty (${existing} rows): refusing to import twice`);

  const users = new Map<string, number>();
  const kbs = new Map<string, number>();
  const docs = new Map<string, number>();
  const models = new Map<string, number>();
  const sessions = new Map<string, number>();
  const messages = new Map<string, number>();
  const verified = new Map<string, number>();
  const need = (m: Map<string, number>, id: string | null | undefined, what: string) => {
    if (id == null) return null;
    const n = m.get(id);
    if (n === undefined) throw new Error(`no new id for ${what} ${id}`);
    return n;
  };

  for (const u of byDate(backup.users)) users.set(u.id, (await prisma.user.create({ data: omit(u, "id") as any })).id);
  for (const m of byDate(backup.aiModels)) models.set(m.id, (await prisma.aIModel.create({ data: omit(m, "id") as any })).id);
  for (const k of byDate(backup.knowledgeBases)) {
    kbs.set(k.id, (await prisma.knowledgeBase.create({ data: { ...omit(k, "id"), ownerId: need(users, k.ownerId, "user")! } as any })).id);
  }
  for (const d of byDate(backup.documents)) {
    const data = { ...omit(d, "id"), uploadedById: need(users, d.uploadedById, "user")!, knowledgeBaseId: need(kbs, d.knowledgeBaseId, "kb") };
    docs.set(d.id, (await prisma.document.create({ data: data as any })).id);
  }
  // Chunks: nothing references their ids; keep document order + chunk order.
  const chunks = [...backup.documentChunks].sort((a, b) => (a.documentId === b.documentId ? a.chunkIndex - b.chunkIndex : a.createdAt - b.createdAt));
  for (let i = 0; i < chunks.length; i += 200) {
    await prisma.documentChunk.createMany({
      data: chunks.slice(i, i + 200).map((c) => ({ ...omit(c, "id"), documentId: need(docs, c.documentId, "document")! })) as any,
    });
  }
  for (const j of byDate(backup.trainingJobs)) {
    await prisma.trainingJob.create({ data: { ...omit(j, "id"), createdById: need(users, j.createdById, "user")!, resultModelId: need(models, j.resultModelId, "model") } as any });
  }
  for (const s of byDate(backup.chatSessions)) {
    const data = { ...omit(s, "id"), userId: need(users, s.userId, "user")!, knowledgeBaseId: need(kbs, s.knowledgeBaseId, "kb"), modelId: need(models, s.modelId, "model") };
    sessions.set(s.id, (await prisma.chatSession.create({ data: data as any })).id);
  }
  for (const m of byDate(backup.chatMessages)) {
    messages.set(m.id, (await prisma.chatMessage.create({ data: { ...omit(m, "id"), sessionId: need(sessions, m.sessionId, "session")! } as any })).id);
  }
  for (const v of byDate(backup.verifiedAnswers)) {
    const data = { ...omit(v, "id", "createdBy"), createdById: v.createdById ? need(users, v.createdById, "user") : null, messageId: v.messageId ? messages.get(v.messageId) ?? null : null };
    verified.set(v.id, (await prisma.verifiedAnswer.create({ data: data as any })).id);
  }

  // Ids inside chat_messages.sources: knowledge-base documents and verified answers.
  let rewritten = 0;
  for (const m of backup.chatMessages.filter((x) => x.sources)) {
    let sources: Row[];
    try { sources = JSON.parse(m.sources); } catch { continue; }
    let changed = false;
    for (const s of sources) {
      const id = s.documentId;
      if (typeof id !== "string" || !id) continue; // web results: ""
      const n = s.verified ? verified.get(id) : docs.get(id);
      if (n !== undefined) { s.documentId = n; changed = true; } // chat-file ids stay as they are
    }
    if (changed) {
      await prisma.chatMessage.update({ where: { id: messages.get(m.id)! }, data: { sources: JSON.stringify(sources) } });
      rewritten++;
    }
  }

  // Chat attachment folders are named after the session id.
  const chatDir = path.resolve(env.UPLOAD_DIR, "chat");
  let moved = 0;
  for (const [oldId, newId] of sessions) {
    const from = path.join(chatDir, oldId);
    if (fs.existsSync(from)) { fs.renameSync(from, path.join(chatDir, String(newId))); moved++; }
  }

  const counts = {
    users: [backup.users.length, await prisma.user.count()],
    knowledgeBases: [backup.knowledgeBases.length, await prisma.knowledgeBase.count()],
    documents: [backup.documents.length, await prisma.document.count()],
    documentChunks: [backup.documentChunks.length, await prisma.documentChunk.count()],
    aiModels: [backup.aiModels.length, await prisma.aIModel.count()],
    chatSessions: [backup.chatSessions.length, await prisma.chatSession.count()],
    chatMessages: [backup.chatMessages.length, await prisma.chatMessage.count()],
    trainingJobs: [backup.trainingJobs.length, await prisma.trainingJob.count()],
    verifiedAnswers: [backup.verifiedAnswers.length, await prisma.verifiedAnswer.count()],
  };
  for (const [k, [before, after]] of Object.entries(counts)) console.log(`${k.padEnd(16)} backup ${String(before).padStart(4)}  now ${String(after).padStart(4)}  ${before === after ? "OK" : "MISMATCH"}`);
  console.log(`sources rewritten in ${rewritten} messages, ${moved} chat folders renamed`);
  fs.writeFileSync(
    file.replace(/\.json$/, "-idmap.json"),
    JSON.stringify({ users: [...users], knowledgeBases: [...kbs], documents: [...docs], chatSessions: [...sessions], chatMessages: [...messages], verifiedAnswers: [...verified] }, null, 1),
  );
}

(mode === "drop" ? drop() : importAll())
  .catch((err) => {
    console.error("FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
