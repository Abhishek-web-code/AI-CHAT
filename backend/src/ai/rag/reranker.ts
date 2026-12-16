import path from "path";
import { env } from "../../config/env";

/**
 * Cross-encoder reranker: reads the question and each passage together and scores how well
 * the passage answers it. Much more exact than comparing embeddings, but slower, so it only
 * reorders the few dozen candidates that hybrid search found. Runs locally (no API calls).
 * RERANK_MODEL="" turns it off.
 */
type Tokenizer = (a: string[], o: { text_pair: string[]; padding: boolean; truncation: boolean; max_length?: number }) => unknown;
type Model = (inputs: unknown) => Promise<{ logits: { data: Float32Array | number[]; dims: number[] } }>;

let loading: Promise<{ tokenizer: Tokenizer; model: Model } | null> | null = null;
let failedAt = 0;

function load() {
  if (!env.RERANK_MODEL) return Promise.resolve(null);
  if (!loading) {
    loading = (async () => {
      const t = Date.now();
      const hf = await import("@huggingface/transformers");
      hf.env.cacheDir = path.resolve(env.VECTOR_STORE_DIR, "models");
      const tokenizer = (await hf.AutoTokenizer.from_pretrained(env.RERANK_MODEL)) as unknown as Tokenizer;
      const model = (await hf.AutoModelForSequenceClassification.from_pretrained(env.RERANK_MODEL, { dtype: "q8" })) as unknown as Model;
      console.log(`[rerank] ${env.RERANK_MODEL} loaded in ${Date.now() - t} ms`);
      return { tokenizer, model };
    })().catch((err) => {
      console.error("[rerank] could not load the model, using search order:", (err as Error).message);
      failedAt = Date.now();
      return null;
    });
  }
  return loading;
}

const BATCH = 8;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/**
 * Scores 0..1 for each passage against the question, or null when the reranker is off or
 * failed (callers then keep their own order).
 */
export async function rerankScores(question: string, passages: string[]): Promise<number[] | null> {
  if (!passages.length) return [];
  // After a load failure, try again in 10 minutes (e.g. the network was down).
  if (failedAt && Date.now() - failedAt > 10 * 60_000) { loading = null; failedAt = 0; }
  const r = await load();
  if (!r) return null;
  try {
    const scores: number[] = [];
    for (let i = 0; i < passages.length; i += BATCH) {
      const batch = passages.slice(i, i + BATCH);
      const inputs = r.tokenizer(batch.map(() => question), { text_pair: batch, padding: true, truncation: true, max_length: 512 });
      const { logits } = await r.model(inputs);
      const perRow = logits.dims[1] ?? 1;
      for (let k = 0; k < batch.length; k++) scores.push(sigmoid(Number(logits.data[k * perRow + (perRow - 1)])));
    }
    return scores;
  } catch (err) {
    console.error("[rerank] failed, using search order:", (err as Error).message);
    return null;
  }
}

/** Reorders candidate indexes by reranker score and keeps topK. Falls back to the given order. */
export async function rerank<T extends { content: string }>(question: string, candidates: T[], topK: number): Promise<T[]> {
  const scores = await rerankScores(question, candidates.map((c) => c.content));
  if (!scores) return candidates.slice(0, topK);
  return candidates
    .map((c, i) => ({ c, s: scores[i], i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, topK)
    .map((x) => x.c);
}

/** Load the model in the background so the first question is fast. */
export function warmUpReranker() {
  void load();
}
