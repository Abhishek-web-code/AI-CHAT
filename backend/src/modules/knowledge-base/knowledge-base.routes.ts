import { Router } from "express";
import { toId } from "../../utils/id";
import { z } from "zod";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validateBody } from "../../middlewares/validate.middleware";
import { kbUpload } from "../../middlewares/upload.middleware";
import { retrieve, buildContext } from "../../ai/rag/retriever";
import * as kb from "./knowledge-base.service";
import { kbReport } from "./kb-report";
import { CRAWL_DEFAULT_PAGES, CRAWL_MAX_PAGES, crawlStatus, startCrawl } from "./site-crawl";

const router = Router();
router.use(requireAuth);

const kbSchema = z.object({
  name: z.string().trim().min(1).max(150),
  description: z.string().trim().max(1000).optional(),
});

const id = (p: unknown) => toId(p, "knowledge base id");

router.get("/", async (req, res) => {
  res.json({ success: true, data: await kb.list(req.user!) });
});

router.post("/", validateBody(kbSchema), async (req, res) => {
  res.status(201).json({ success: true, data: await kb.create(req.user!, req.body.name, req.body.description) });
});

router.patch("/:id", validateBody(kbSchema.partial()), async (req, res) => {
  res.json({ success: true, data: await kb.update(req.user!, id(req.params.id), req.body) });
});

const accessSchema = z.object({
  visibility: z.enum(kb.VISIBILITIES),
  memberIds: z.array(z.number().int().positive()).max(1000).default([]),
});

// Who can see / chat with this knowledge base (owner or admin)
router.get("/:id/access", async (req, res) => {
  res.json({ success: true, data: await kb.getAccess(req.user!, id(req.params.id)) });
});

router.put("/:id/access", validateBody(accessSchema), async (req, res) => {
  res.json({ success: true, data: await kb.setAccess(req.user!, id(req.params.id), req.body) });
});

router.delete("/:id", async (req, res) => {
  await kb.remove(req.user!, id(req.params.id));
  res.status(204).end();
});

router.get("/:id/documents", async (req, res) => {
  res.json({ success: true, data: await kb.listDocuments(req.user!, id(req.params.id)) });
});

router.post("/:id/documents", kbUpload.array("files", 10), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  res.status(202).json({ success: true, data: await kb.addDocuments(req.user!, id(req.params.id), files) });
});

// Import a web page / online PDF by its link
const urlSchema = z.object({
  url: z.string().trim().url().max(2000),
  // true: also import the site's other pages (pricing, courses, contact...) in the background
  crawl: z.boolean().default(false),
  maxPages: z.number().int().min(1).max(CRAWL_MAX_PAGES).default(CRAWL_DEFAULT_PAGES),
});
router.post("/:id/urls", validateBody(urlSchema), async (req, res) => {
  const kbId = id(req.params.id);
  if (req.body.crawl) return res.status(202).json({ success: true, data: { crawl: await startCrawl(req.user!, kbId, req.body.url, req.body.maxPages) } });
  res.status(202).json({ success: true, data: await kb.addUrl(req.user!, kbId, req.body.url) });
});

// Progress of a website import (null when none was started since the server started)
router.get("/:id/crawl", async (req, res) => {
  const kbId = id(req.params.id);
  await kb.get(req.user!, kbId);
  res.json({ success: true, data: crawlStatus(kbId) });
});

// FAQs written in the app (no file)
const faqSchema = z.object({ question: z.string().trim().min(3).max(1000), answer: z.string().trim().min(1).max(20000) });
const faqId = (p: unknown) => toId(p, "FAQ id");
router.get("/:id/faqs", async (req, res) => {
  res.json({ success: true, data: await kb.listFaqs(req.user!, id(req.params.id)) });
});
router.post("/:id/faqs", validateBody(faqSchema), async (req, res) => {
  res.status(201).json({ success: true, data: await kb.addFaq(req.user!, id(req.params.id), req.body) });
});
router.patch("/:id/faqs/:faqId", validateBody(faqSchema.partial()), async (req, res) => {
  res.json({ success: true, data: await kb.updateFaq(req.user!, id(req.params.id), faqId(req.params.faqId), req.body) });
});
router.delete("/:id/faqs/:faqId", async (req, res) => {
  await kb.removeFaq(req.user!, id(req.params.id), faqId(req.params.faqId));
  res.status(204).end();
});

// Usage report (owner or admin): most used documents, questions it could not answer, 👎 answers
router.get("/:id/report", async (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  res.json({ success: true, data: await kbReport(req.user!, id(req.params.id), days) });
});

// Debug: see which chunks a question retrieves
router.get("/:id/search", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (!q) return res.json({ success: true, data: [] });
  await kb.get(req.user!, id(req.params.id));
  const { sources } = buildContext(await retrieve(id(req.params.id), q));
  res.json({ success: true, data: sources });
});

export default router;
