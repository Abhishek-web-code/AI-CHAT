/**
 * Keyword search (BM25) to go with vector search. Vectors find text with the same
 * meaning; keywords find exact names, numbers, codes and amounts ("HR-204",
 * "Rs 45,000", "Ramesh Verma") that embeddings often miss.
 */

const STOPWORDS = new Set(
  (
    // English
    "a an the and or but if of to in on at by for with from as is are was were be been being am do does did done " +
    "have has had having it its this that these those there here what which who whom whose when where why how " +
    "i me my we our you your he him his she her they them their can could should would will shall may might must " +
    "not no yes so than then too very just about into over under again also any all some each such only own same " +
    "tell please give show explain list want know get need much many more most other " +
    // Hinglish / Hindi in Latin script
    "kya kyu kyun kyon hai hain h ho hoga hogi tha thi the ka ki ke ko ne se me mein mai main par pe aur ya bhi " +
    "kaun kon kab kaise kaisa kaisi kitna kitni kitne kaha kahan batao bataiye btao bta bata samjhao " +
    "mujhe hume humein hamein mera meri mere apna apni apne yeh ye woh wo voh is us iska uska unka " +
    "kr kar karo kare karna karte nahi nhi na jo to tab ab abhi wala wali wale raha rahi rahe " +
    // Hindi (Devanagari)
    "क्या है हैं था थी थे का की के को ने से में पर और या भी कौन कब कैसे कितना कितनी कितने बताओ बताइए यह वह इस उस"
  ).split(/\s+/),
);

/** Lowercased words; codes like "hr-204" or "15/04/2026" are kept whole and also split into parts. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const words = text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+(?:[.\-/:][\p{L}\p{M}\p{N}]+)*/gu) ?? [];
  for (const w of words) {
    const parts = /[.\-/:]/.test(w) ? [w, ...w.split(/[.\-/:]/)] : [w];
    for (const p of parts) {
      if (STOPWORDS.has(p)) continue;
      if (p.length < 2 && !/\d/.test(p)) continue;
      out.push(p);
    }
  }
  return out;
}

export interface KeywordScore {
  /** BM25 score */
  score: number;
  /** Share (0..1) of the query's keyword weight (IDF) found in the text */
  coverage: number;
}

const K1 = 1.2;
const B = 0.75;

export class KeywordIndex {
  private tf: Map<string, number>[];
  private len: number[];
  private avgLen: number;
  private df = new Map<string, number>();

  constructor(texts: string[]) {
    this.tf = texts.map((t) => {
      const m = new Map<string, number>();
      for (const tok of tokenize(t)) m.set(tok, (m.get(tok) ?? 0) + 1);
      return m;
    });
    this.len = this.tf.map((m) => [...m.values()].reduce((a, b) => a + b, 0));
    this.avgLen = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length) || 1;
    for (const m of this.tf) for (const tok of m.keys()) this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
  }

  get size() {
    return this.tf.length;
  }

  private idf(tok: string) {
    const n = this.df.get(tok) ?? 0;
    const N = this.tf.length;
    return Math.log(1 + (N - n + 0.5) / (n + 0.5));
  }

  /** Scores every text for one query. */
  score(query: string): KeywordScore[] {
    const terms = [...new Set(tokenize(query))];
    // Terms not in any text still count in the total, so "CEO of Tesla" barely matches a text with only "Tesla".
    const weights = terms.map((t) => ({ t, w: this.df.has(t) ? this.idf(t) : Math.log(1 + (this.tf.length + 0.5) / 0.5) }));
    const total = weights.reduce((a, x) => a + x.w, 0);
    return this.tf.map((m, i) => {
      let score = 0;
      let found = 0;
      for (const { t, w } of weights) {
        const f = m.get(t);
        if (!f) continue;
        found += w;
        score += (w * f * (K1 + 1)) / (f + K1 * (1 - B + (B * this.len[i]) / this.avgLen));
      }
      return { score, coverage: total ? found / total : 0 };
    });
  }

  /** Best score per text over several queries (e.g. the original question and its English rewrite). */
  scoreMany(queries: string[]): KeywordScore[] {
    const best: KeywordScore[] = this.tf.map(() => ({ score: 0, coverage: 0 }));
    for (const q of queries) {
      this.score(q).forEach((s, i) => {
        if (s.score > best[i].score) best[i].score = s.score;
        if (s.coverage > best[i].coverage) best[i].coverage = s.coverage;
      });
    }
    return best;
  }
}

/** A keyword match counts only if it covers at least this much of the question's keywords. */
const MIN_COVERAGE = 0.5;
/** Reciprocal-rank-fusion constant. */
const RRF_K = 60;

/**
 * Hybrid selection. `vector[i]` is the cosine score of item i, `keyword[i]` its BM25 result.
 * Items qualify through either search (vector >= minScore, or a strong keyword match);
 * they are then ranked by reciprocal rank fusion of both rankings.
 * Returns item indexes, best first.
 */
/**
 * Chunks with nothing to answer from: a page header/footer only ("192 IIMA HR Policy Manual 2023")
 * or a table of contents ("Casual Leave ........ 69"). They only push real text out of the results.
 */
export function isJunkChunk(text: string) {
  return (text.match(/\.{8,}/g) || []).length >= 2 || (text.match(/\p{L}{3,}/gu) || []).length < 12;
}

export function hybridRank(vector: number[], keyword: KeywordScore[], topK: number, minScore: number): number[] {
  const n = vector.length;
  const byVec = [...Array(n).keys()].sort((a, b) => vector[b] - vector[a]);
  const vecRank = new Map(byVec.map((idx, r) => [idx, r]));

  const kwMax = Math.max(0, ...keyword.map((k) => k.score));
  const byKw = [...Array(n).keys()].filter((i) => keyword[i].score > 0).sort((a, b) => keyword[b].score - keyword[a].score);
  const kwRank = new Map(byKw.map((idx, r) => [idx, r]));

  const candidates = new Set<number>();
  for (const i of byVec.slice(0, topK * 2)) if (vector[i] >= minScore) candidates.add(i);
  for (const i of byKw.slice(0, topK)) {
    if (keyword[i].coverage >= MIN_COVERAGE && keyword[i].score >= kwMax * 0.4) candidates.add(i);
  }

  const fused = (i: number) =>
    1 / (RRF_K + (vecRank.get(i) ?? n)) + (kwRank.has(i) && keyword[i].coverage >= MIN_COVERAGE ? 1 / (RRF_K + kwRank.get(i)!) : 0);
  return [...candidates].sort((a, b) => fused(b) - fused(a)).slice(0, topK);
}
