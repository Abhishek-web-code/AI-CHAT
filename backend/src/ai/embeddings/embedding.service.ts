import path from "path";
import { env } from "../../config/env";

// @huggingface/transformers is ESM-only; load it lazily via dynamic import.
type FeatureExtractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

let extractorPromise: Promise<FeatureExtractor> | null = null;

async function getExtractor(): Promise<FeatureExtractor> {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const t = Date.now();
      const hf = await import("@huggingface/transformers");
      hf.env.cacheDir = path.resolve(env.VECTOR_STORE_DIR, "models");
      const fe = await hf.pipeline("feature-extraction", env.EMBEDDING_MODEL, { dtype: "q8" });
      console.log(`[embeddings] ${env.EMBEDDING_MODEL} loaded in ${Date.now() - t} ms`);
      return fe as unknown as FeatureExtractor;
    })().catch((err) => {
      extractorPromise = null;
      throw err;
    });
  }
  return extractorPromise;
}

const BATCH = 16;

// e5 models expect "query: " / "passage: " prefixes.
async function embed(texts: string[], prefix: "query: " | "passage: "): Promise<Float32Array[]> {
  const fe = await getExtractor();
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map((t) => prefix + t);
    const res = await fe(batch, { pooling: "mean", normalize: true });
    for (const v of res.tolist()) out.push(Float32Array.from(v));
  }
  return out;
}

export const embedPassages = (texts: string[]) => embed(texts, "passage: ");
export const embedQuery = async (text: string) => (await embed([text], "query: "))[0];

/** Start loading the model in the background so the first request is fast. */
export function warmUpEmbeddings() {
  getExtractor().catch((e) => console.error("[embeddings] failed to load:", (e as Error).message));
}

export function vectorToBytes(v: Float32Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer);
}

export function bytesToVector(b: Uint8Array): Float32Array {
  // copy so the Float32Array is 4-byte aligned
  return new Float32Array(Uint8Array.from(b).buffer);
}
