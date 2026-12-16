import { isIP } from "net";
import { KeywordIndex } from "../rag/keyword";
import { rankByTrust, trustScore } from "./trust";

/**
 * Lightweight web search without API keys or Groq tokens:
 *  - DuckDuckGo (lite HTML) for general facts
 *  - Google News RSS for recent events, results and news
 * The results are short snippets that are put into the prompt, so any model
 * (including ones without Groq's browser_search) can answer current questions.
 */

export interface WebResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
  date?: string; // ISO date, news only
  /** The parts of the page most relevant to the query (top results only) */
  pageText?: string;
  /** Thumbnail (news), shown with the source */
  image?: string;
}

const PAGES_TO_READ = 3;
const PAGE_TIMEOUT_MS = 3500; // all pages are read in parallel; slow sites are skipped
const PAGE_MAX_BYTES = 1_500_000;
const PAGE_TEXT_CHARS = 1100; // per page, in the prompt

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const TIMEOUT_MS = 7000;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; results: WebResult[] }>();

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", middot: "·", bull: "•", copy: "©", reg: "®", trade: "™",
  rarr: "→", larr: "←", times: "×", deg: "°", rupee: "₹", euro: "€", pound: "£", frac12: "½",
};

export function decode(s: string) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

const clean = (html: string) => decode(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

async function get(url: string) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function duckDuckGo(query: string, limit: number): Promise<WebResult[]> {
  const html = await get("https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(query));
  const results: WebResult[] = [];
  // Each result: <a href=... class='result-link'>Title</a> ... <td class='result-snippet'>...</td> ... <span class='link-text'>domain/path</span>
  const re = /<a[^>]+href="([^"]+)"[^>]*class='result-link'>([\s\S]*?)<\/a>[\s\S]*?<td class='result-snippet'>([\s\S]*?)<\/td>/g;
  for (const m of html.matchAll(re)) {
    let url = decode(m[1]);
    if (/duckduckgo\.com\/y\.js/.test(url)) continue; // ad
    const target = /[?&]uddg=([^&]+)/.exec(url);
    if (target) url = decodeURIComponent(target[1]);
    if (url.startsWith("//")) url = "https:" + url;
    let source = "";
    try { source = new URL(url).hostname.replace(/^www\./, ""); } catch { continue; }
    results.push({ title: clean(m[2]), url, snippet: clean(m[3]), source });
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * Google News groups reports of one story: the item's description lists the other outlets'
 * headlines. Those go into the snippet, so the model can check a story against several papers.
 */
function alsoReported(descriptionXml: string, ownTitle: string) {
  const html = decode(decode(descriptionXml)); // the description is HTML escaped inside XML
  const others: string[] = [];
  for (const li of html.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
    const title = clean(/<a[^>]*>([\s\S]*?)<\/a>/.exec(li[1])?.[1] ?? "");
    const by = clean(/<font[^>]*>([\s\S]*?)<\/font>/.exec(li[1])?.[1] ?? "");
    if (title && !ownTitle.startsWith(title.slice(0, 40))) others.push(by ? `${title} (${by})` : title);
  }
  return others.length ? `Also reported: ${others.slice(0, 3).join("; ")}` : "";
}

function parseNewsRss(xml: string): WebResult[] {
  const items: WebResult[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const raw = (name: string) => new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(m[1])?.[1] ?? "";
    const tag = (name: string) => clean(raw(name));
    const source = tag("source");
    // Titles look like "Headline - Publisher"
    const title = source ? tag("title").replace(new RegExp(`\\s+-\\s+${source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "") : tag("title");
    const pub = new Date(tag("pubDate"));
    items.push({
      title,
      url: tag("link"),
      snippet: alsoReported(raw("description"), title),
      source: source || "Google News",
      date: Number.isNaN(pub.getTime()) ? undefined : pub.toISOString(),
    });
  }
  return items;
}

async function googleNews(query: string, limit: number): Promise<WebResult[]> {
  const items = parseNewsRss(await get("https://news.google.com/rss/search?q=" + encodeURIComponent(query) + "&hl=en-IN&gl=IN&ceid=IN:en"));
  // Newest first, trusted outlets first among those
  items.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return rankByTrust(items).slice(0, limit);
}

/**
 * Bing News RSS: real article links (readable), a description and a thumbnail per story.
 * Its thumbnails are added to the Google News stories with the same headline.
 */
async function bingNews(query: string, limit: number, timeoutMs = TIMEOUT_MS): Promise<WebResult[]> {
  const res = await fetch("https://www.bing.com/news/search?format=rss&mkt=en-IN&q=" + encodeURIComponent(query), {
    headers: { "User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  const items: WebResult[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name: string) => clean(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(m[1])?.[1] ?? "");
    const link = decode(tag("link"));
    const target = /[?&]url=([^&]+)/.exec(link);
    const url = target ? decodeURIComponent(target[1]) : link;
    if (!isPublicUrl(url)) continue;
    const img = decode(tag("News:Image"));
    const pub = new Date(tag("pubDate"));
    items.push({
      title: tag("title"),
      url,
      snippet: tag("description"),
      source: tag("News:Source") || new URL(url).hostname.replace(/^www\./, ""),
      date: Number.isNaN(pub.getTime()) ? undefined : pub.toISOString(),
      image: /^https?:\/\/(www|th)\.bing\.com\/th\?/.test(img) ? img.replace(/^http:/, "https:") + "&w=400&h=225&c=14" : undefined,
    });
    if (items.length >= limit) break;
  }
  return items;
}

const words = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
/** Share of the shorter headline's words found in the other one. */
function sameStory(a: string, b: string, min = 0.6) {
  const wa = words(a);
  const wb = words(b);
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (small.size < 3) return false;
  let hit = 0;
  for (const w of small) if (big.has(w)) hit++;
  return hit / small.size >= min;
}

/**
 * Gives results without a picture the thumbnail of a Bing story with (nearly) the same headline.
 * `perResult[i]`: Bing results of a search for result i's own headline (a looser match is enough there).
 */
function addImages(results: WebResult[], bing: WebResult[], perResult?: WebResult[][]) {
  for (const [i, r] of results.entries()) {
    if (r.image) continue;
    const match =
      bing.find((b) => b.image && sameStory(r.title, b.title)) ??
      perResult?.[i]?.find((b) => b.image && sameStory(r.title, b.title, 0.34));
    if (match) {
      r.image = match.image;
      if (!r.snippet || r.snippet.startsWith("Also reported")) r.snippet = [match.snippet, r.snippet].filter(Boolean).join(" ");
    }
  }
}

/** Google News "Top stories" for India: the main stories right now, in Google's order of importance. */
async function topStories(limit: number): Promise<WebResult[]> {
  const items = parseNewsRss(await get("https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en"));
  return items.filter((r) => trustScore(r) >= 0).slice(0, limit);
}

/** "top news headlines in India today", "aaj ki taaza khabar", "latest news"... */
export function isHeadlinesQuery(q: string) {
  return /\b(headlines?|top (news|stories)|latest news|today'?s news|news today|breaking news|main news|aaj ki (khabar|khabrein|news)|taaza khabar|samachar|khabrein)\b/i.test(q);
}

/** Only public http(s) hosts: never fetch localhost or private-network addresses. */
function isPublicUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !isIP(h)) return false;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  if (isIP(h) === 6 && (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80") || h.startsWith("::ffff:"))) return false;
  return true;
}

/** Visible text of an HTML page, one block (paragraph, list item, table row, heading) per line. */
function htmlToText(html: string) {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|header|aside|form|button|select)\b[\s\S]*?<\/\1>/gi, " ");
  return body
    .replace(/<\/?(p|div|li|tr|h[1-6]|br|section|article|table|ul|ol|dd|dt|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .split("\n")
    .map((l) => clean(l).replace(/(\s*\|\s*)+$/, ""))
    .filter((l) => l.length >= 25 || (/\d/.test(l) && l.length >= 8))
    // Drop leftovers of inline JSON / code
    .filter((l) => (l.match(/[{}"\\<>[\]]/g)?.length ?? 0) / l.length < 0.04);
}

/** Fetches a page and keeps the passages most relevant to the query. */
async function readPage(url: string, query: string): Promise<string> {
  if (!isPublicUrl(url)) return "";
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9", Accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    redirect: "follow",
  });
  if (!res.ok || !isPublicUrl(res.url) || !/text\/html|xhtml/i.test(res.headers.get("content-type") ?? "")) return "";
  if (Number(res.headers.get("content-length") ?? 0) > PAGE_MAX_BYTES) return "";
  const html = (await res.text()).slice(0, PAGE_MAX_BYTES);

  // Group lines into ~400-char passages, then pick the best ones by keyword score.
  const passages: string[] = [];
  let cur = "";
  for (const line of htmlToText(html)) {
    if (cur && cur.length + line.length > 400) { passages.push(cur); cur = ""; }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) passages.push(cur);
  if (!passages.length) return "";

  const scores = new KeywordIndex(passages).score(query);
  const order = passages.map((_, i) => i).filter((i) => scores[i].score > 0).sort((a, b) => scores[b].score - scores[a].score);
  const picked: number[] = [];
  let used = 0;
  for (const i of order) {
    if (used + passages[i].length > PAGE_TEXT_CHARS) continue;
    picked.push(i);
    used += passages[i].length;
  }
  // Keep the page order so tables and lists stay readable.
  return picked.sort((a, b) => a - b).map((i) => passages[i]).join("\n…\n");
}

/** Adds page text to the top web results (not news: their links are Google redirects). */
async function readTopPages(results: WebResult[], query: string) {
  const targets = results.filter((r) => r.snippet && !r.pageText && !r.url.includes("news.google.com")).slice(0, PAGES_TO_READ);
  await Promise.all(
    targets.map(async (r) => {
      try {
        r.pageText = (await readPage(r.url, `${query} ${r.title}`)) || undefined;
      } catch (err) {
        console.warn(`[search] could not read ${r.source}:`, (err as Error).message);
      }
    }),
  );
}

const QUERY_STOP = new Set(("the and for with from that this what which who whom whose where when how why are was were is its into about " +
  "top best latest list today news new current recent most more than over under per vs").split(" "));
/** Word stems (first 5 letters, accents removed) so "Indians" meets "India", "businessmen" meets "business". */
const stems = (s: string) =>
  new Set((s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !QUERY_STOP.has(w)).map((w) => w.slice(0, 5)));

/**
 * Drops results that are not about the query: they must share its key words (two of them when the query has three
 * or more). A search for "top 5 richest businessmen India" also brings back a murder case and Warren Buffett.
 */
export function relevantResults(query: string, results: WebResult[]) {
  const want = stems(query);
  if (!want.size) return results;
  const need = want.size >= 3 ? 2 : 1;
  const kept = results.filter((r) => {
    const have = stems(`${r.title} ${r.snippet ?? ""}`);
    let n = 0;
    for (const w of want) if (have.has(w)) n++;
    return n >= need;
  });
  if (kept.length < results.length) console.log(`[search] dropped ${results.length - kept.length} off-topic results for "${query}"`);
  return kept;
}

/**
 * Wikipedia's own search API: the intro of the best matching articles. Free, reliable, and kept up to date
 * (office holders, rankings, places), so it stands in for a general web search when DuckDuckGo refuses us.
 */
async function wikipedia(query: string, limit: number): Promise<WebResult[]> {
  const url = "https://en.wikipedia.org/w/api.php?action=query&format=json&generator=search&prop=extracts|info&exintro=1&explaintext=1" +
    `&exchars=1500&inprop=url&gsrlimit=${limit}&gsrsearch=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { "User-Agent": "AI-Training-Platform/1.0 (self-hosted chatbot)" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { query?: { pages?: Record<string, { title: string; index: number; extract?: string; fullurl: string }> } };
  return Object.values(data.query?.pages ?? {})
    .sort((a, b) => a.index - b.index)
    .filter((p) => p.extract && !/may refer to:?\s*$/.test(p.extract.trim()))
    .map((p) => ({
      title: p.title,
      url: p.fullurl,
      snippet: p.extract!.replace(/\s+/g, " ").slice(0, 300),
      source: "Wikipedia",
      pageText: p.extract!.trim(), // the intro is the page text: no need to read the page again
    }));
}

/**
 * Searches the web. With `news`, recent headlines come first (good for results,
 * scores, elections, announcements). Never throws: returns [] when every source fails.
 */
export async function webSearch(query: string, opts: { news?: boolean } = {}): Promise<WebResult[]> {
  const q = query.trim().slice(0, 300);
  if (!q) return [];
  const key = `${opts.news ? "n" : "g"}:${q.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.results;

  const failed = (what: string) => (err: unknown) => (console.warn(`[search] ${what} failed:`, (err as Error).message), [] as WebResult[]);
  let results: WebResult[];
  if (isHeadlinesQuery(q)) {
    // "Top news today": the main stories (each with other outlets' headlines), plus a search.
    const [top, news] = await Promise.all([topStories(10).catch(failed("top stories")), googleNews(q, 4).catch(failed("google news"))]);
    const seen = new Set(top.map((r) => r.title.toLowerCase().slice(0, 50)));
    results = [...top, ...news.filter((r) => trustScore(r) === 1 && !seen.has(r.title.toLowerCase().slice(0, 50)))];
    // A picture and a short description per story: look each headline up on Bing News (in parallel, best effort).
    const found = await Promise.all(results.slice(0, 10).map((r) => bingNews(r.title, 3, 3500).catch(() => [] as WebResult[])));
    addImages(results, found.flat(), found);
  } else {
    const [web, news, bing, wiki] = await Promise.all([
      duckDuckGo(q, opts.news ? 4 : 6).catch(failed("duckduckgo")),
      googleNews(q, opts.news ? 6 : 3).catch(failed("google news")),
      bingNews(q, opts.news ? 8 : 4).catch(failed("bing news")),
      opts.news ? Promise.resolve([] as WebResult[]) : wikipedia(q, 2).catch(failed("wikipedia")),
    ]);
    addImages(news, bing);
    // Bing stories that Google did not have (real links, so their pages can be read too)
    const extra = rankByTrust(bing.filter((b) => !news.some((n) => sameStory(n.title, b.title)))).slice(0, opts.news ? 3 : 2);
    results = relevantResults(q, opts.news ? [...news, ...extra, ...rankByTrust(web)] : [...wiki, ...rankByTrust(web), ...news, ...extra]);
  }
  await readTopPages(results, q);

  if (results.length) cache.set(key, { at: Date.now(), results });
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return results;
}

/** Formats results as numbered lines for the prompt. */
export function formatResults(results: WebResult[], offset = 0) {
  return results
    .map((r, i) => {
      const date = r.date ? ` (${new Date(r.date).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })})` : "";
      const page = r.pageText ? `\n    From the page:\n    ${r.pageText.replace(/\n/g, "\n    ")}` : "";
      return `[${i + 1 + offset}] ${r.title}${date} — ${r.source}${r.snippet ? `\n    ${r.snippet}` : ""}${page}`;
    })
    .join("\n");
}
