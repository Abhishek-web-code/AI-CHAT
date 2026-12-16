import dns from "dns/promises";
import { isIP } from "net";

/** Loopback, private, link-local, CGNAT and other non-public addresses. */
export function isPrivateIp(ip: string) {
  const v = ip.toLowerCase();
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (isIP(v) === 6) {
    if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
    return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff");
  }
  return true;
}

export class UrlFetchError extends Error {}

/** Throws unless the URL is http(s) and its host resolves only to public addresses. */
async function assertPublic(u: URL) {
  if (!/^https?:$/.test(u.protocol)) throw new UrlFetchError("Only http:// and https:// links can be imported.");
  if (u.username || u.password) throw new UrlFetchError("Links with a username or password are not allowed.");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    throw new UrlFetchError("Local or internal addresses cannot be imported.");
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await dns.lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new UrlFetchError(`Could not find the website "${host}".`);
    }
  }
  if (!addresses.length || addresses.some(isPrivateIp)) throw new UrlFetchError("Local or internal addresses cannot be imported.");
}

export interface Fetched {
  url: string; // after redirects
  contentType: string;
  body: Buffer;
}

/**
 * Downloads a public web page or file: checks every redirect hop against private addresses,
 * stops at a size limit and a timeout.
 */
export async function fetchPublic(raw: string, opts: { maxBytes: number; timeoutMs?: number; userAgent: string }): Promise<Fetched> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UrlFetchError("That is not a valid link.");
  }
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 20_000);

  for (let hop = 0; hop <= 5; hop++) {
    await assertPublic(url);
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal,
        headers: { "User-Agent": opts.userAgent, Accept: "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
      });
    } catch (err) {
      const e = err as Error;
      throw new UrlFetchError(e.name === "TimeoutError" ? "The website took too long to answer." : "Could not open the link.");
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location")!, url);
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) throw new UrlFetchError(`The website answered with HTTP ${res.status}.`);
    if (Number(res.headers.get("content-length") ?? 0) > opts.maxBytes)
      throw new UrlFetchError(`The page is larger than ${Math.round(opts.maxBytes / 1024 / 1024)} MB.`);

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > opts.maxBytes) throw new UrlFetchError(`The page is larger than ${Math.round(opts.maxBytes / 1024 / 1024)} MB.`);
      chunks.push(Buffer.from(chunk));
    }
    return { url: url.toString(), contentType: res.headers.get("content-type") ?? "", body: Buffer.concat(chunks) };
  }
  throw new UrlFetchError("Too many redirects.");
}
