import { prisma } from "../src/lib/prisma";
(async () => {
  const ch = await prisma.documentChunk.findMany({ select: { id: true, content: true, pageNumber: true } });
  const terms = process.argv.slice(2);
  for (const t of terms) {
    const re = new RegExp(t, "i");
    const hits = ch.filter((c) => re.test(c.content) && !/\.{10,}/.test(c.content)).slice(0, 3);
    for (const h of hits) { const i = h.content.search(re); console.log(`[${t}] #${h.id} p${h.pageNumber}: ${h.content.slice(Math.max(0, i - 120), i + 260).replace(/\s+/g, " ")}`); }
  }
  await prisma.$disconnect();
})();
