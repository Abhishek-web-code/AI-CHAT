import crypto from "crypto";

/** Small in-memory cache with expiry and a size cap (oldest entries go first). */
export class TtlCache<V> {
  private map = new Map<string, { value: V; expires: number }>();
  hits = 0;
  misses = 0;

  constructor(private ttlMs: number, private max = 500) {}

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e || e.expires < Date.now()) {
      if (e) this.map.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    return e.value;
  }

  set(key: string, value: V, ttlMs = this.ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }

  delete(key: string) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

/** Short stable key for any text. */
export const hashKey = (...parts: unknown[]) => crypto.createHash("sha1").update(JSON.stringify(parts)).digest("base64url");
