import { TtlCache } from "../../utils/ttl-cache";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middlewares/error.middleware";

/**
 * Pictures and short descriptions of people, places and organisations named in an answer,
 * from Wikipedia's free REST API. Cached for a day. Only confident matches are returned:
 * every word of the name must be in the Wikipedia title ("Gautam Adani" -> "Gautam Adani",
 * "Economic Times" -> "The Economic Times"), and disambiguation pages are skipped.
 *
 * Stored in the database too: media_entities (every lookup, so Wikipedia is asked once per name:
 * found names are refreshed after 30 days, misses after 3) and chat_messages.media (the cards of
 * each answer, so an old chat shows them at once).
 */

export interface Entity {
  name: string;
  title: string;
  description: string;
  extract: string;
  image?: string;
  imageLarge?: string;
  url: string;
}

const UA = "AI-Training-Platform/1.0 (self-hosted chatbot)";
const cache = new TtlCache<Entity | null>(24 * 3_600_000, 2000);

/** Words of a name, accents removed ("Gītā" -> "gita"; Devanagari is kept as it is). */
const tokens = (s: string) =>
  (s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !["the", "of", "and"].includes(w));

/** Titles and honorifics that Wikipedia titles leave out ("Lord Krishna" -> "Krishna", "Maharishi Ved Vyasa" -> "Ved Vyasa"). */
const HONORIFICS = new Set(("lord shri sri shree shrimad srimad bhagwan bhagavan maharishi maharshi rishi sage saint sant guru swami goddess god " +
  "dr mr mrs ms sir smt pm cm prime minister chief president king queen emperor raja rani").split(" "));

/** Spelling-free form of a romanised word: "Bhagwat" and "Bhagavad", "Ved" and "Veda" come out the same. */
const skeleton = (w: string) => w.replace(/w/g, "v").replace(/d/g, "t").replace(/(?<=.)[aeiouy]/g, "").replace(/(.)\1+/g, "$1");

/**
 * Is this Wikipedia page about the name? Every word of the name (honorifics dropped) must be in the title, or be the
 * same word spelled differently, or (for a word that is not in the title) start a word of the page's opening lines
 * ("Ved Vyasa" -> "Vyasa ... also known as Vedavyasa"). At least one word must be in the title.
 */
function matches(name: string, page: { title: string; extract?: string }) {
  const title = tokens(page.title.replace(/\s*\(.*\)\s*$/, ""));
  const head = tokens((page.extract ?? "").slice(0, 400));
  const all = tokens(name);
  const core = all.filter((w) => !HONORIFICS.has(w));
  const n = core.length ? core : all;
  const sameAs = (w: string, t: string) => w === t || (w.length >= 3 && skeleton(w).length >= 3 && skeleton(w) === skeleton(t));
  const inTitle = (w: string) => title.some((t) => sameAs(w, t));
  const inHead = (w: string) => w.length >= 3 && head.some((t) => sameAs(w, t) || (t.startsWith(w) && t.length > w.length));
  return n.length > 0 && n.some(inTitle) && n.every((w) => inTitle(w) || inHead(w));
}

async function getJson(url: string) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
}

type Summary = {
  type?: string; title?: string; description?: string; extract?: string;
  thumbnail?: { source: string }; originalimage?: { source: string }; content_urls?: { desktop?: { page?: string } };
};

async function summary(lang: string, title: string) {
  return (await getJson(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`)) as Summary | null;
}

/** The 500px version of a Wikimedia thumbnail (Wikimedia only serves set widths: 330, 500, 960…) (the original can be 4000px wide). */
const large = (thumb?: string) => (thumb && /\/\d+px-[^/]+$/.test(thumb) ? thumb.replace(/\/\d+px-([^/]+)$/, "/500px-$1") : undefined);

async function lookup(name: string): Promise<Entity | null> {
  // "I'm", "AI", "Mr X": too short to be a name worth a picture.
  if (!tokens(name).some((w) => w.length >= 3 || /[\u0900-\u097F]/.test(w))) return null;
  const lang = /[\u0900-\u097F]/.test(name) ? "hi" : "en";
  // The final title is checked, not the asked one: a redirect can land on another topic ("Casual leave" -> "Sick leave").
  const ok = (p: Summary | null): p is Summary & { title: string; extract: string } =>
    Boolean(p && p.type !== "disambiguation" && p.title && p.extract && matches(name, { title: p.title, extract: p.extract }));
  let s = await summary(lang, name);
  if (!ok(s)) {
    // Not an exact title: take Wikipedia's best search hit, if it is the same name.
    // A disambiguation page ("Puducherry": city or union territory) -> the search lists the topics: prefer one that
    // is the same name with only a "(...)" added, like "Puducherry (union territory)".
    const found = (await getJson(`https://${lang}.wikipedia.org/w/api.php?action=opensearch&limit=5&namespace=0&format=json&search=${encodeURIComponent(name)}`)) as unknown as [string, string[]] | null;
    const same = (t: string) => tokens(t.replace(/\s*\(.*\)\s*$/, "")).join(" ") === tokens(name).join(" ");
    const hits = (found?.[1] ?? []).filter((t) => t !== s?.title);
    const ordered = [...hits.filter(same), ...hits.filter((t) => !same(t))].slice(0, 2);
    s = null;
    for (const t of ordered) {
      const next = await summary(lang, t);
      if (ok(next)) { s = next; break; }
    }
  }
  if (!ok(s)) {
    // "Lord Krishna", "Maharishi Ved Vyasa": try again without the honorific.
    const bare = name.split(/\s+/).filter((w) => !HONORIFICS.has(w.toLowerCase())).join(" ");
    s = bare && bare !== name ? await summary(lang, bare) : null;
    if (!ok(s)) return null;
  }
  return {
    name,
    title: s.title,
    description: s.description ?? "",
    extract: s.extract.length > 700 ? s.extract.slice(0, 700).replace(/\s+\S*$/, "") + "…" : s.extract,
    image: s.thumbnail?.source,
    imageLarge: large(s.thumbnail?.source) ?? s.originalimage?.source,
    url: s.content_urls?.desktop?.page ?? `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title)}`,
  };
}

const DAY = 86_400_000;
const FOUND_DAYS = 30;
const MISS_DAYS = 3;

/** From the database, if fresh enough. undefined = not stored (or stale). */
async function fromDb(key: string): Promise<Entity | null | undefined> {
  const row = await prisma.mediaEntity.findUnique({ where: { nameKey: key } });
  if (!row) return undefined;
  const age = Date.now() - row.fetchedAt.getTime();
  if (age > (row.found ? FOUND_DAYS : MISS_DAYS) * DAY) return undefined;
  if (!row.found) return null;
  return {
    name: row.name, title: row.title ?? row.name, description: row.description ?? "", extract: row.extract ?? "",
    image: row.image ?? undefined, imageLarge: row.imageLarge ?? undefined, url: row.url ?? "",
  };
}

async function toDb(key: string, name: string, e: Entity | null) {
  const data = {
    name: name.slice(0, 200), found: Boolean(e), title: e?.title.slice(0, 300) ?? null, description: e?.description.slice(0, 500) ?? null,
    extract: e?.extract ?? null, image: e?.image?.slice(0, 1000) ?? null, imageLarge: e?.imageLarge?.slice(0, 1000) ?? null,
    url: e?.url.slice(0, 1000) ?? null, fetchedAt: new Date(),
  };
  await prisma.mediaEntity.upsert({ where: { nameKey: key }, create: { nameKey: key, ...data }, update: data });
}

async function resolve(name: string): Promise<Entity | null> {
  const key = name.toLowerCase().slice(0, 200);
  const mem = cache.get(key);
  if (mem !== undefined) return mem && { ...mem, name };
  const stored = await fromDb(key).catch(() => undefined);
  if (stored !== undefined) {
    cache.set(key, stored);
    return stored && { ...stored, name };
  }
  try {
    const e = await lookup(name);
    cache.set(key, e);
    await toDb(key, name, e).catch((err) => console.warn("[media] could not save:", (err as Error).message));
    return e;
  } catch (err) {
    console.warn(`[media] ${name}: ${(err as Error).message}`);
    return null; // not stored: try again next time (e.g. Wikipedia rate limit)
  }
}

/** Looks up several names, 3 at a time (Wikipedia limits fast clients). Names without a confident match are left out. */
export async function entities(names: string[]): Promise<Entity[]> {
  const unique = [...new Set(names.map((n) => n.trim()).filter((n) => n.length >= 3 && n.length <= 80))].slice(0, 10);
  const out: (Entity | null)[] = [];
  for (let i = 0; i < unique.length; i += 3) out.push(...(await Promise.all(unique.slice(i, i + 3).map(resolve))));
  // The same page found under two names ("Mukesh Ambani", "Ambani"): keep the first.
  const seen = new Set<string>();
  return out.filter((e): e is Entity => Boolean(e) && !seen.has(e!.title) && Boolean(seen.add(e!.title)));
}

/** Looks up the names and stores the cards with the user's answer (chat_messages.media). */
export async function entitiesForMessage(userId: number, messageId: number, names: string[]) {
  const message = await prisma.chatMessage.findUnique({ where: { id: messageId }, include: { session: { select: { userId: true } } } });
  if (!message || message.session.userId !== userId || message.role !== "assistant") throw new AppError(404, "Message not found");
  const found = await entities(names);
  await prisma.chatMessage.update({ where: { id: messageId }, data: { media: JSON.stringify(found) } });
  return found;
}
