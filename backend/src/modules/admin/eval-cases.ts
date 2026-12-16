import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { detectLanguage } from "../../utils/language";

/**
 * Test cases made from wrong answers. `npm run eval -- answers` runs them together with evals/answers.json,
 * so a mistake that was fixed is checked again after every change.
 *
 * `expect` is typed by the admin: groups separated by ";", alternatives by "|".
 *   "Bhishma; Vyasa|Vyas"  ->  the reply must contain "Bhishma" AND ("Vyasa" OR "Vyas").
 */
export function parseExpect(text: string): string[][] {
  const groups = text.split(";").map((g) => g.split("|").map((s) => s.trim()).filter(Boolean)).filter((g) => g.length);
  if (!groups.length) throw new AppError(400, "Add at least one word or number the right answer must contain");
  return groups;
}

const view = (c: { id: number; question: string; expect: string; lang: string | null; messageId: number | null; createdAt: Date }) => ({
  ...c,
  expect: JSON.parse(c.expect) as string[][],
});

export async function listEvalCases() {
  return (await prisma.evalCase.findMany({ orderBy: { id: "desc" } })).map(view);
}

export async function addEvalCase(adminId: number, data: { question: string; expect: string; messageId?: number }) {
  const question = data.question.trim();
  const dupe = await prisma.evalCase.findFirst({ where: { question } });
  if (dupe) throw new AppError(409, "This question is already in the test set");
  const row = await prisma.evalCase.create({
    data: { question, expect: JSON.stringify(parseExpect(data.expect)), lang: detectLanguage(question), messageId: data.messageId ?? null, createdById: adminId },
  });
  return view(row);
}

export async function deleteEvalCase(id: number) {
  const row = await prisma.evalCase.findUnique({ where: { id } });
  if (!row) throw new AppError(404, "Test case not found");
  await prisma.evalCase.delete({ where: { id } });
}
