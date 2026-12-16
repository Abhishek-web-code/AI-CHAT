import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { bytesToVector, embedQuery, vectorToBytes } from "../../ai/embeddings/embedding.service";
import { env } from "../../config/env";
import { groqProvider } from "../../ai/providers/groq.provider";
import { clearAnswers, forgetMessage } from "../chatbot/answer-cache";

/**
 * Verified answers: Q&A pairs confirmed by people. When a new question is close
 * enough in meaning to a verified question, its answer is given to the model with
 * top priority (over memory, web results and documents).
 */

export type VerifiedStatus = "active" | "pending";

interface Entry {
  id: number;
  question: string;
  answer: string;
  vector: Float32Array;
}

export interface VerifiedMatch {
  id: number;
  question: string;
  answer: string;
  score: number;
}

let cache: Entry[] | null = null;
let cachedAt = 0;
const CACHE_MS = 60_000; // also picks up changes made by another server process
const invalidate = () => {
  cache = null;
  clearAnswers(); // cached chat answers may contradict the new verified answer
};

async function loadActive(): Promise<Entry[]> {
  if (cache && Date.now() - cachedAt < CACHE_MS) return cache;
  cachedAt = Date.now();
  const rows = await prisma.verifiedAnswer.findMany({
    where: { status: "active", embedding: { not: null } },
    select: { id: true, question: true, answer: true, embedding: true },
  });
  cache = rows.map((r) => ({ id: r.id, question: r.question, answer: r.answer, vector: bytesToVector(r.embedding!) }));
  return cache;
}

/** Verified answers whose question matches one of the queries (same meaning, any language). */
export async function findVerified(queries: string[], limit = 3): Promise<VerifiedMatch[]> {
  const entries = await loadActive();
  const list = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  if (!entries.length || !list.length) return [];

  const vectors = await Promise.all(list.map((q) => embedQuery(q)));
  const matches = entries
    .map((e) => {
      let best = -1;
      for (const q of vectors) {
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * e.vector[i];
        if (dot > best) best = dot;
      }
      return { id: e.id, question: e.question, answer: e.answer, score: best };
    })
    .filter((m) => m.score >= env.VERIFIED_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  if (matches.length) {
    prisma.verifiedAnswer
      .updateMany({ where: { id: { in: matches.map((m) => m.id) } }, data: { uses: { increment: 1 } } })
      .catch(() => undefined);
  }
  return matches;
}

const publicFields = {
  id: true, question: true, answer: true, botAnswer: true, status: true, uses: true, messageId: true, reason: true, createdAt: true, updatedAt: true,
  createdBy: { select: { id: true, name: true, email: true } },
} as const;

export async function list(status?: string) {
  return prisma.verifiedAnswer.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: "desc" }, { updatedAt: "desc" }], // pending first
    select: publicFields,
  });
}

export async function create(data: {
  question: string;
  answer: string;
  status: VerifiedStatus;
  createdById: number;
  messageId?: number;
  botAnswer?: string;
}) {
  if (data.status === "active" && !data.answer.trim()) throw new AppError(400, "Add the correct answer first");
  const vector = await embedQuery(data.question);
  const row = await prisma.verifiedAnswer.create({
    data: { ...data, embedding: vectorToBytes(vector) },
    select: publicFields,
  });
  invalidate();
  return row;
}

export async function update(id: number, data: { question?: string; answer?: string; status?: VerifiedStatus }) {
  const existing = await prisma.verifiedAnswer.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Verified answer not found");
  const status = data.status ?? existing.status;
  if (status === "active" && !(data.answer ?? existing.answer).trim()) {
    throw new AppError(400, "Type the correct answer before approving");
  }
  const embedding = data.question && data.question !== existing.question ? vectorToBytes(await embedQuery(data.question)) : undefined;
  const row = await prisma.verifiedAnswer.update({
    where: { id },
    data: { ...data, ...(embedding ? { embedding } : {}) },
    select: publicFields,
  });
  invalidate();
  return row;
}

export async function remove(id: number) {
  const existing = await prisma.verifiedAnswer.findUnique({ where: { id } });
  if (!existing) throw new AppError(404, "Verified answer not found");
  await prisma.verifiedAnswer.delete({ where: { id } });
  invalidate();
}

/**
 * Follow-ups like "hindi m convert kro" or "aur uska?" mean nothing on their own: write the
 * full question using the chat before it, so it can match the same question later.
 */
async function standaloneQuestion(asked: { sessionId: number; createdAt: Date }, question: string) {
  const before = await prisma.chatMessage.findMany({
    where: { sessionId: asked.sessionId, createdAt: { lt: asked.createdAt } },
    orderBy: { createdAt: "desc" },
    take: 4,
    select: { role: true, content: true },
  });
  if (!before.length) return question; // first question of the chat: already standalone
  const words = question.split(/\s+/).length;
  const followUp = words <= 6 || /\b(isko|isse|iska|uska|uski|unka|ye|yeh|woh|wo|this|that|it|its|them|convert|translate|aur|and|again|phir|dobara)\b/i.test(question);
  if (!followUp) return question;
  const lastUser = before.find((m) => m.role === "user")?.content ?? "";
  const chat = [...before].reverse().map((m) => `${m.role}: ${m.content.slice(0, 400)}`).join("\n");
  try {
    const r = await groqProvider.chat(
      [
        {
          role: "system",
          content:
            "Rewrite the user's latest message as ONE complete question or request that makes sense on its own, " +
            "naming what it refers to from the conversation (people, topics, documents). Keep the user's language and style. " +
            'Example: conversation about "Yogi Adityanath\'s birthday" + latest "hindi m convert kro" -> ' +
            '"Yogi Adityanath ka birthday kab hai? (Hindi mein batao)". Output only the rewritten question.',
        },
        { role: "user", content: `Conversation:\n${chat}\n\nLatest message: ${question}` },
      ],
      { model: env.QUERY_REWRITE_MODEL || undefined, task: "helper", webSearch: false, temperature: 0, maxTokens: 400 },
    );
    const q = r.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim().split("\n")[0].replace(/^["']|["']$/g, "").trim();
    if (q.length > 3 && q.length <= 500) return q;
  } catch (err) {
    console.warn("[verified] could not rewrite follow-up question:", (err as Error).message);
  }
  return lastUser ? `${lastUser.slice(0, 300)} — ${question}` : question;
}

/**
 * 👍/👎 on an assistant message.
 * - 👎 always reports the question and the bot's answer to the admins ("Waiting for approval"),
 *   once per message. A correction, if given, is stored as the proposed right answer.
 * - A correction from an admin is active right away.
 * - Taking the 👎 back removes a report that has no answer yet.
 */
export async function giveFeedback(
  user: { id: number; role: string },
  messageId: number,
  rating: "up" | "down" | null,
  correction?: string,
  reason?: string,
) {
  const message = await prisma.chatMessage.findUnique({ where: { id: messageId }, include: { session: { select: { userId: true } } } });
  if (!message || message.session.userId !== user.id) throw new AppError(404, "Message not found");
  if (message.role !== "assistant") throw new AppError(400, "Feedback is only for assistant answers");

  // The reason stays with a 👎 (a later 👎 without a reason keeps it); 👍 or no rating clears it.
  await prisma.chatMessage.update({
    where: { id: messageId },
    data: { feedback: rating, feedbackReason: rating === "down" ? (reason ?? message.feedbackReason) : null },
  });
  if (rating === "down") forgetMessage(messageId); // never serve this answer from the cache again

  const isAdmin = user.role === "ADMIN";
  const answer = correction?.trim() ?? "";
  const report = await prisma.verifiedAnswer.findFirst({ where: { messageId }, orderBy: { createdAt: "desc" } });

  if (rating !== "down") {
    if (report && report.status === "pending" && !report.answer.trim()) await remove(report.id);
    return { messageId, feedback: rating, verified: null };
  }

  const asked = await prisma.chatMessage.findFirst({
    where: { sessionId: message.sessionId, role: "user", createdAt: { lte: message.createdAt } },
    orderBy: { createdAt: "desc" },
  });
  let question = asked?.content.trim();
  if (question && !report && asked) question = await standaloneQuestion(asked, question);
  if (!question) {
    // e.g. an image-only question: nothing to match later
    if (answer) throw new AppError(400, "This answer has no text question to save the correction for");
    return { messageId, feedback: rating, verified: null };
  }

  let verified;
  if (report && (report.status === "pending" || isAdmin)) {
    // Same message reported again: add the correction to the existing report.
    verified = answer
      ? await update(report.id, { answer, ...(isAdmin ? { status: "active" as const } : {}) })
      : await prisma.verifiedAnswer.findUnique({ where: { id: report.id }, select: publicFields });
  } else {
    verified = await create({
      question,
      answer,
      botAnswer: message.content,
      status: isAdmin && answer ? "active" : "pending",
      createdById: user.id,
      messageId,
    });
  }
  if (reason && verified?.id) {
    await prisma.verifiedAnswer.update({ where: { id: verified.id }, data: { reason } });
    verified = { ...verified, reason };
  }
  return { messageId, feedback: rating, verified };
}

/** The user question an assistant message answered. */
async function questionFor(message: { sessionId: number; createdAt: Date }) {
  return prisma.chatMessage.findFirst({
    where: { sessionId: message.sessionId, role: "user", createdAt: { lte: message.createdAt } },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Answers users marked 👍 that are not verified yet (newest first), with the question asked.
 * The admin can turn one into a verified answer with one click.
 */
export async function likedAnswers(take = 50) {
  const used = await prisma.verifiedAnswer.findMany({ where: { messageId: { not: null } }, select: { messageId: true } });
  const messages = await prisma.chatMessage.findMany({
    where: { role: "assistant", feedback: "up", id: { notIn: used.map((u) => u.messageId!) } },
    orderBy: { createdAt: "desc" },
    take: Math.min(take, 200),
    include: { session: { select: { user: { select: { id: true, name: true, email: true } } } } },
  });
  const out = [];
  for (const m of messages) {
    const asked = await questionFor(m);
    if (!asked?.content.trim()) continue; // image-only question: nothing to match later
    out.push({
      messageId: m.id,
      question: asked.content,
      answer: m.content,
      likedBy: m.session.user,
      createdAt: m.createdAt,
    });
  }
  return out;
}

/** Turns a 👍 answer into an active verified answer. The admin may edit the question or answer first. */
export async function verifyLiked(adminId: number, messageId: number, edits: { question?: string; answer?: string } = {}) {
  const message = await prisma.chatMessage.findUnique({ where: { id: messageId } });
  if (!message || message.role !== "assistant") throw new AppError(404, "Answer not found");
  const existing = await prisma.verifiedAnswer.findFirst({ where: { messageId } });
  if (existing) throw new AppError(409, "This answer is already in verified answers");
  const asked = await questionFor(message);
  const question = edits.question?.trim() || (asked?.content.trim() ? await standaloneQuestion(asked, asked.content.trim()) : "");
  if (!question) throw new AppError(400, "This answer has no text question to save");
  // Sources like [1] point at search results that will not be there next time.
  const answer = (edits.answer?.trim() || message.content).replace(/ ?\[\d{1,2}\](?!\()/g, "").trim();
  return create({ question, answer, status: "active", createdById: adminId, messageId });
}
