/** Lists the models of the backup AI provider (FALLBACK_API_URL / FALLBACK_API_KEY). Run: npm run ai:models */
import OpenAI from "openai";
import { env } from "../src/config/env";

(async () => {
  if (!env.FALLBACK_API_URL) {
    console.log("FALLBACK_API_URL is empty in .env");
    return;
  }
  const client = new OpenAI({ baseURL: env.FALLBACK_API_URL, apiKey: env.FALLBACK_API_KEY || "none" });
  try {
    const ids: string[] = [];
    for await (const m of client.models.list()) ids.push(m.id.replace(/^models\//, ""));
    console.log(`${ids.length} models at ${env.FALLBACK_API_URL}:\n` + ids.sort().map((id) => "  " + id).join("\n"));
    console.log(`\nFALLBACK_MODEL is "${env.FALLBACK_MODEL}"${ids.includes(env.FALLBACK_MODEL) ? " (found)" : " (NOT in the list)"}`);
  } catch (err) {
    console.error("Could not list models:", (err as Error).message);
    process.exitCode = 1;
  }
})();
