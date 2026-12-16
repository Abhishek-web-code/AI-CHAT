import { prisma } from "../../lib/prisma";
import { getManageable } from "./knowledge-base.service";
import { FAQ_MIME } from "./faq-const";

type Actor = { id: number; role: string };
interface StoredSource { documentId?: number | string; fileName?: string; snippet?: string; url?: string; verified?: boolean }

const parse = (json: string | null): StoredSource[] => {
  try {
    return json ? (JSON.parse(json) as StoredSource[]) : [];
  } catch {
    return [];
  }
};
/** Greetings and thanks are not questions the knowledge base failed. */
const isRealQuestion = (q: string) => /\?/.test(q) || (q.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3;
const normalize = (q: string) => q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * How a knowledge base is used over the last `days` days: questions asked, how many were answered from it,
 * which documents were cited, which were never used, questions it could not answer and 👎 answers.
 * "Answered" = the answer cites at least one of its documents.
 */
export async function kbReport(actor: Actor, kbId: number, days: number) {
  await getManageable(actor, kbId);
  const since = new Date(Date.now() - days * 86_400_000);

  // Answers record their knowledge base since this feature existed; older ones use their chat's current knowledge base.
  const firstTagged = await prisma.chatMessage.findFirst({ where: { knowledgeBaseId: { not: null } }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
  const cutoff = firstTagged?.createdAt ?? new Date();
  const answers = await prisma.chatMessage.findMany({
    where: {
      role: "assistant",
      createdAt: { gte: since },
      OR: [{ knowledgeBaseId: kbId }, { knowledgeBaseId: null, createdAt: { lt: cutoff }, session: { knowledgeBaseId: kbId } }],
    },
    select: { id: true, sessionId: true, sources: true, feedback: true, feedbackReason: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  // The question each answer replied to: the latest user message before it in the same chat.
  const sessionIds = [...new Set(answers.map((a) => a.sessionId))];
  const userMsgs = sessionIds.length
    ? await prisma.chatMessage.findMany({
        where: { sessionId: { in: sessionIds }, role: "user", createdAt: { gte: new Date(since.getTime() - 3_600_000) } },
        select: { sessionId: true, content: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const bySession = new Map<number, typeof userMsgs>();
  for (const m of userMsgs) bySession.set(m.sessionId, [...(bySession.get(m.sessionId) ?? []), m]);
  const questionFor = (a: (typeof answers)[number]) =>
    [...(bySession.get(a.sessionId) ?? [])].reverse().find((m) => m.createdAt <= a.createdAt)?.content.trim() ?? "";

  const docs = await prisma.document.findMany({
    where: { knowledgeBaseId: kbId },
    select: { id: true, originalName: true, mimeType: true, status: true, createdAt: true },
  });
  const docIds = new Set(docs.map((d) => d.id));
  const usage = new Map<number, { uses: number; lastUsed: Date }>();
  const faqUses = new Map<string, number>();
  const unanswered = new Map<string, { question: string; count: number; lastAsked: Date }>();
  const disliked: { question: string; reason: string | null; at: Date; messageId: number }[] = [];
  let questions = 0;
  let answered = 0;
  let up = 0;
  let down = 0;

  for (const a of answers) {
    const question = questionFor(a);
    if (!isRealQuestion(question)) continue;
    questions++;
    if (a.feedback === "up") up++;
    if (a.feedback === "down") {
      down++;
      disliked.push({ question: question.slice(0, 500), reason: a.feedbackReason, at: a.createdAt, messageId: a.id });
    }
    const used = parse(a.sources).filter((s) => typeof s.documentId === "number" && !s.verified && !s.url && docIds.has(s.documentId));
    if (used.length) {
      answered++;
      for (const id of new Set(used.map((s) => s.documentId as number))) {
        const u = usage.get(id) ?? { uses: 0, lastUsed: a.createdAt };
        usage.set(id, { uses: u.uses + 1, lastUsed: a.createdAt });
      }
      for (const s of used) {
        const q = /^Q: (.+)/.exec(s.snippet ?? "")?.[1];
        if (q && docs.find((d) => d.id === s.documentId)?.mimeType === FAQ_MIME) faqUses.set(q, (faqUses.get(q) ?? 0) + 1);
      }
    } else {
      const key = normalize(question);
      const u = unanswered.get(key);
      unanswered.set(key, { question: question.slice(0, 500), count: (u?.count ?? 0) + 1, lastAsked: a.createdAt });
    }
  }

  const documents = docs
    .map((d) => ({
      id: d.id,
      name: d.originalName,
      faq: d.mimeType === FAQ_MIME,
      status: d.status,
      uses: usage.get(d.id)?.uses ?? 0,
      lastUsed: usage.get(d.id)?.lastUsed ?? null,
    }))
    .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));

  return {
    days,
    since,
    totals: { questions, answered, unanswered: questions - answered, up, down },
    documents,
    faq: [...faqUses].map(([question, uses]) => ({ question, uses })).sort((a, b) => b.uses - a.uses).slice(0, 20),
    unanswered: [...unanswered.values()].sort((a, b) => b.count - a.count || +b.lastAsked - +a.lastAsked).slice(0, 50),
    disliked: disliked.reverse().slice(0, 30),
  };
}
