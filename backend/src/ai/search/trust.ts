/**
 * How much to trust a web result. Established news outlets, government sites and reference
 * sites come first; round-up pages written for students ("school assembly headlines",
 * "current affairs quiz") come last or are dropped, because they compress the news into
 * one line and the model then fills in details that are not true.
 */

const TRUSTED_DOMAINS = [
  // Government / official
  "gov.in", "nic.in", "pib.gov.in", "rbi.org.in", "sebi.gov.in", "eci.gov.in", "isro.gov.in", "mea.gov.in", "who.int", "un.org",
  // News agencies and national papers / channels
  "reuters.com", "apnews.com", "ptinews.com", "aninews.in", "bbc.com", "bbc.co.uk", "dw.com", "aljazeera.com", "theguardian.com", "nytimes.com", "cnn.com",
  "thehindu.com", "indianexpress.com", "hindustantimes.com", "timesofindia.indiatimes.com", "ndtv.com", "livemint.com", "economictimes.indiatimes.com",
  "business-standard.com", "deccanherald.com", "telegraphindia.com", "thestatesman.com", "tribuneindia.com", "theprint.in", "scroll.in", "indiatoday.in",
  "thewire.in", "moneycontrol.com", "financialexpress.com", "news18.com", "firstpost.com", "outlookindia.com", "thequint.com",
  // Reference / sports
  "wikipedia.org", "britannica.com", "cricbuzz.com", "espncricinfo.com", "icc-cricket.com", "bcci.tv",
];

// Publisher names as Google News gives them (its links are redirects, so the name is all we have).
const TRUSTED_NAMES = [
  "reuters", "associated press", "ap news", "press trust of india", "pti", "ani", "bbc", "dw", "al jazeera", "the guardian", "new york times", "cnn",
  "the hindu", "the indian express", "indian express", "hindustan times", "times of india", "the times of india", "ndtv", "mint", "livemint",
  "the economic times", "economic times", "business standard", "deccan herald", "the telegraph", "the statesman", "the tribune", "tribune india",
  "theprint", "scroll", "india today", "the wire", "moneycontrol", "financial express", "news18", "firstpost", "outlook", "the quint",
  "press information bureau", "pib", "cricbuzz", "espncricinfo", "sportstar", "wikipedia",
];

const LOW_DOMAINS = ["jagranjosh.com", "testbook.com", "adda247.com", "byjus.com", "gktoday.in", "affairscloud.com", "examstocks.com", "udaipurkiran.com"];
const LOW_TITLE = /school assembly|assembly (news|headlines)|current affairs|gk (questions|quiz)|quiz|for students|news headlines for school|daily news (wrap|digest) for/i;

const host = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};
const onDomain = (h: string, list: string[]) => list.some((d) => h === d || h.endsWith("." + d));

/** 1 = trusted, 0 = unknown, -1 = low quality */
export function trustScore(r: { url: string; source: string; title: string }): -1 | 0 | 1 {
  if (LOW_TITLE.test(r.title)) return -1;
  const h = host(r.url);
  if (h && onDomain(h, LOW_DOMAINS)) return -1;
  if (h && !h.endsWith("news.google.com") && onDomain(h, TRUSTED_DOMAINS)) return 1;
  const name = r.source.toLowerCase().trim();
  if (onDomain(name, TRUSTED_DOMAINS) || TRUSTED_NAMES.includes(name)) return 1;
  return 0;
}

/**
 * Trusted first (keeping the original order within each group). Low-quality results are
 * dropped when at least `keep` others remain.
 */
export function rankByTrust<T extends { url: string; source: string; title: string }>(results: T[], keep = 3): T[] {
  const scored = results.map((r, i) => ({ r, i, t: trustScore(r) }));
  const good = scored.filter((x) => x.t >= 0);
  const pool = good.length >= keep ? good : scored;
  return pool.sort((a, b) => b.t - a.t || a.i - b.i).map((x) => x.r);
}
