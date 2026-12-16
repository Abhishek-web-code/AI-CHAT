import fs from "fs/promises";
import { parse as parseHtml } from "node-html-parser";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";
import { fetchPublic } from "../../utils/url-fetch";
import { download, getManageable, saveWebPage } from "./knowledge-base.service";

type Actor = { id: number; role: string };

/**
 * "Import the whole website": from the page given, follow links to other pages of the same site
 * (pricing, courses, contact, about...) and add each one as a document, in the background.
 * Shallow pages first; never login/cart/checkout pages, files, or what robots.txt disallows.
 */
export const CRAWL_DEFAULT_PAGES = 20;
export const CRAWL_MAX_PAGES = 60;
const UA = "AI-Training-Platform/1.0 (knowledge base import)";
const DELAY_MS = 400; // be polite to the site
const MAX_DEPTH = 3;

const SKIP_PATH = /\/(log-?in|log-?out|sign-?in|sign-?up|register|cart|checkout|basket|account|my-account|dashboard|profile|password|admin|wp-admin|wp-login|enroll|payment|subscribe|unsubscribe|search|tag|tags|author|feed|amp|print|share|cdn-cgi)(\/|$)/i;
const SKIP_EXT = /\.(jpe?g|png|gif|webp|svg|ico|css|js|json|xml|zip|rar|7z|gz|mp3|mp4|avi|mov|wmv|webm|woff2?|ttf|eot|exe|dmg|apk|docx?|xlsx?|pptx?|csv)$/i;

export interface CrawlStatus {
  running: boolean;
  startUrl: string;
  maxPages: number;
  added: number;
  skipped: number;
  failed: number;
  current?: string;
  startedAt: string;
  finishedAt?: string;
  note?: string;
}
const status = new Map<number, CrawlStatus>();

export const crawlStatus = (kbId: number) => status.get(kbId) ?? null;

const host = (u: URL) => u.hostname.replace(/^www\./, "").toLowerCase();

/** Same site, http(s), no query/fragment, no files, no account pages. Returns the normalized URL or null. */
function pageUrl(href: string, base: URL): string | null {
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || host(u) !== host(base)) return null;
  if (u.search || SKIP_EXT.test(u.pathname) || SKIP_PATH.test(u.pathname)) return null;
  u.hash = "";
  u.protocol = base.protocol;
  u.hostname = base.hostname;
  const path = u.pathname.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
  return `${u.origin}${path}`;
}

/** Disallow rules for "*" (or our name) and the Sitemap: lines of robots.txt; empty when there is none. */
async function readRobots(origin: string): Promise<{ rules: string[]; sitemaps: string[] }> {
  const sitemaps: string[] = [];
  try {
    const r = await fetchPublic(`${origin}/robots.txt`, { maxBytes: 512 * 1024, userAgent: UA, timeoutMs: 10_000 });
    const rules: string[] = [];
    let applies = false;
    let inAgents = false;
    for (const raw of r.body.toString("utf8").split(/\r?\n/)) {
      const line = raw.replace(/#.*/, "").trim();
      const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
      if (!m) continue;
      const [, key, value] = m;
      if (/^sitemap$/i.test(key)) {
        sitemaps.push(value);
        continue;
      }
      if (/^user-agent$/i.test(key)) {
        if (!inAgents) applies = false;
        inAgents = true;
        if (value === "*" || /ai-training-platform/i.test(value)) applies = true;
      } else {
        inAgents = false;
        if (applies && /^disallow$/i.test(key) && value) rules.push(value);
      }
    }
    return { rules, sitemaps };
  } catch {
    return { rules: [], sitemaps };
  }
}

/** Page URLs listed in the site's sitemap(s) (one level of sitemap index followed), at most `limit`. */
async function sitemapUrls(origin: string, listed: string[], base: URL, limit = 500): Promise<string[]> {
  const out: string[] = [];
  const queue = listed.length ? [...listed] : [`${origin}/sitemap.xml`];
  for (let i = 0; i < queue.length && i < 10 && out.length < limit; i++) {
    try {
      const r = await fetchPublic(queue[i], { maxBytes: 5 * 1024 * 1024, userAgent: UA, timeoutMs: 15_000 });
      const xml = r.body.toString("utf8");
      const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
      if (/<sitemapindex/i.test(xml)) queue.push(...locs.filter((l) => !queue.includes(l)).slice(0, 10));
      else for (const l of locs) {
        const u = pageUrl(l, base);
        if (u && !out.includes(u)) out.push(u);
      }
    } catch {
      // no sitemap: links are enough
    }
  }
  return out.slice(0, limit);
}

const allowed = (url: string, rules: string[]) => {
  const path = new URL(url).pathname;
  return !rules.some((rule) => {
    const re = new RegExp("^" + rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    return re.test(path);
  });
};

/** Links of a saved HTML page, in page order (menus included: they list the site's main pages). */
async function linksOf(storagePath: string, base: URL) {
  const html = await fs.readFile(storagePath, "utf8");
  const out: string[] = [];
  for (const a of parseHtml(html).querySelectorAll("a[href]")) {
    const u = pageUrl(a.getAttribute("href") ?? "", base);
    if (u && !out.includes(u)) out.push(u);
  }
  return out;
}

/**
 * Starts importing the site in the background. The page given is imported first (or skipped when it is already
 * in the knowledge base); pages already in the knowledge base are skipped.
 */
export async function startCrawl(actor: Actor, kbId: number, startUrl: string, maxPages = CRAWL_DEFAULT_PAGES) {
  await getManageable(actor, kbId);
  if (status.get(kbId)?.running) throw new AppError(409, "This knowledge base is already importing a website. Wait until it finishes.");
  const start = pageUrl(startUrl.trim(), new URL(startUrl.trim())) ?? startUrl.trim();
  const st: CrawlStatus = { running: true, startUrl: start, maxPages, added: 0, skipped: 0, failed: 0, startedAt: new Date().toISOString() };
  status.set(kbId, st);
  crawl(actor, kbId, start, maxPages, st).catch((err) => {
    st.note = (err as Error).message;
    console.error("[crawl] stopped:", st.note);
  }).finally(() => {
    st.running = false;
    st.current = undefined;
    st.finishedAt = new Date().toISOString();
    console.log(`[crawl] ${start}: ${st.added} page(s) added, ${st.skipped} already there, ${st.failed} failed`);
  });
  return st;
}

async function crawl(actor: Actor, kbId: number, start: string, maxPages: number, st: CrawlStatus) {
  const base = new URL(start);
  const { rules, sitemaps } = await readRobots(base.origin);
  const known = new Set(
    (await prisma.document.findMany({ where: { knowledgeBaseId: kbId, sourceUrl: { not: null } }, select: { sourceUrl: true } }))
      .map((d) => pageUrl(d.sourceUrl!, base) ?? d.sourceUrl!),
  );
  // The link can be any page of the site: start with it and the site's home page, then follow links
  // (menus list the main pages), breadth first; pages only listed in the sitemap come last.
  const home = pageUrl("/", base)!;
  const seen = new Set<string>([start, home]);
  let level: string[] = start === home ? [start] : [start, home];
  let sitemap: string[] | null = null;
  for (let depth = 0; depth <= MAX_DEPTH && level.length && st.added < maxPages; depth++) {
    const next: string[] = [];
    // Shorter paths first within a level: /course-price before /blog/2021/some-post
    // (the page given stays first)
    level.sort((a, b) => (a === start ? -1 : b === start ? 1 : new URL(a).pathname.split("/").length - new URL(b).pathname.split("/").length));
    for (const url of level) {
      if (st.added >= maxPages) break;
      if (!allowed(url, rules)) continue;
      st.current = url;
      let storagePath: string | null = null;
      try {
        if (known.has(url)) {
          st.skipped++;
          // Still read its links (from the saved copy) to find the other pages.
          const doc = await prisma.document.findFirst({ where: { knowledgeBaseId: kbId, sourceUrl: { in: [url, url + "/"] } } });
          storagePath = doc?.mimeType === "text/html" ? doc.storagePath : null;
        } else {
          const file = await download(url);
          // A redirect to another site or to a page we already have: drop it.
          const final = pageUrl(file.finalUrl, base);
          if (!final || (final !== url && known.has(final))) {
            await fs.rm(file.storagePath, { force: true });
            st.skipped++;
            continue;
          }
          await saveWebPage(actor, kbId, url, file);
          known.add(url);
          st.added++;
          storagePath = file.mimeType === "text/html" ? file.storagePath : null;
          await new Promise((r) => setTimeout(r, DELAY_MS));
        }
      } catch (err) {
        st.failed++;
        console.warn(`[crawl] ${url}: ${(err as Error).message}`);
      }
      if (storagePath && depth < MAX_DEPTH) {
        for (const link of await linksOf(storagePath, base).catch(() => [])) {
          if (!seen.has(link)) {
            seen.add(link);
            next.push(link);
          }
        }
      }
    }
    level = next;
    // Links ran out before the limit: take the remaining pages from the sitemap.
    if (!level.length && st.added < maxPages && sitemap === null) {
      sitemap = await sitemapUrls(base.origin, sitemaps, base);
      level = sitemap.filter((u) => !seen.has(u));
      level.forEach((u) => seen.add(u));
      depth = Math.min(depth, MAX_DEPTH - 1); // sitemap pages: fetch them, don't follow further
    }
  }
}
