import fs from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { groqProvider } from "../providers/groq.provider";
import type { Section } from "../rag/chunker";
import { extractText, IMAGE_EXTENSIONS } from "../../utils/text-extractor";

export const MAX_OCR_PAGES = 15;

const OCR_PROMPT =
  "Transcribe ALL text on this page exactly as written (any language, keep Hindi in Devanagari). " +
  "Keep the reading order. Write tables as markdown tables. Do not summarize, translate or add comments. " +
  "If the page has no text, reply with an empty string.";

/** Renders the first pages of a PDF and reads them with the vision model. */
async function ocrPdf(filePath: string): Promise<Section[]> {
  if (!env.GROQ_VISION_MODEL) return [];
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: await fs.readFile(filePath) });
  try {
    const shots = await parser.getScreenshot({ first: MAX_OCR_PAGES, scale: 1.6 });
    const sections: Section[] = [];
    for (const page of shots.pages) {
      const url = "data:image/png;base64," + Buffer.from(page.data).toString("base64");
      const r = await groqProvider.chat(
        [{ role: "user", content: [{ type: "text", text: OCR_PROMPT }, { type: "image_url", image_url: { url } }] }],
        { model: env.GROQ_VISION_MODEL, webSearch: false, noFallback: true, temperature: 0, maxTokens: 4096 },
      );
      const text = r.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (text) sections.push({ text, page: page.pageNumber });
    }
    return sections;
  } finally {
    await parser.destroy();
  }
}

export interface Extracted {
  sections: Section[];
  ocr: boolean;
}

const IMAGE_PROMPT =
  "Transcribe ALL text in this image exactly as written (any language, keep Hindi in Devanagari), in reading order. " +
  "Write tables as markdown tables. Then, if the image also shows a chart, diagram, map or photo, add one line starting " +
  "with \"Image:\" that describes what it shows in 1-3 sentences, with any numbers it shows. Do not add other comments. " +
  "If there is no text and nothing meaningful, reply with an empty string.";

/** Largest side sent to the vision model; bigger pictures are scaled down (keeps the request small). */
const IMAGE_MAX_SIDE = 2000;

/** Reads a picture (photo of a notice, scanned page, screenshot) with the vision model. */
async function ocrImage(filePath: string): Promise<Section[]> {
  if (!env.GROQ_VISION_MODEL) throw new Error("Reading pictures needs GROQ_VISION_MODEL in .env.");
  let data: Buffer;
  let mime = "image/jpeg";
  try {
    const sharp = (await import("sharp")).default;
    data = await sharp(await fs.readFile(filePath))
      .rotate() // respect the phone's EXIF orientation
      .resize({ width: IMAGE_MAX_SIDE, height: IMAGE_MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    // No sharp, or a format it cannot read: send the file as it is.
    data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  }
  if (data.length > 3.5 * 1024 * 1024) throw new Error("This picture is too large to read (over 3.5 MB after resizing).");
  const url = `data:${mime};base64,` + data.toString("base64");
  const r = await groqProvider.chat(
    [{ role: "user", content: [{ type: "text", text: IMAGE_PROMPT }, { type: "image_url", image_url: { url } }] }],
    { model: env.GROQ_VISION_MODEL, webSearch: false, noFallback: true, temperature: 0, maxTokens: 4096 },
  );
  const text = dropRepeats(r.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim());
  return text ? [{ text, page: 1 }] : [];
}

/**
 * Vision models sometimes write the text twice, the second time cut into pieces ("Office Holi", "r the annual").
 * Drops lines already contained in the text kept so far (table rows are kept).
 */
export function dropRepeats(text: string) {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  let seen = "";
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const n = norm(line);
    if (n && !n.startsWith("|") && seen.includes(n)) continue;
    kept.push(line);
    if (n) seen += "\n" + n;
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Text extraction with an OCR fallback for scanned / image-only PDFs; pictures are read with the vision model. */
export async function extractWithOcr(filePath: string, originalName: string): Promise<Extracted> {
  if (IMAGE_EXTENSIONS.includes(path.extname(originalName).toLowerCase())) {
    return { sections: await ocrImage(filePath), ocr: true };
  }
  const sections = await extractText(filePath, originalName);
  const isPdf = path.extname(originalName).toLowerCase() === ".pdf";
  const chars = sections.reduce((n, s) => n + s.text.trim().length, 0);
  const pages = Math.max(1, sections.length);

  // Under ~40 characters per page means there is no real text layer.
  if (isPdf && chars / pages < 40) {
    const ocr = await ocrPdf(filePath);
    if (ocr.length) return { sections: ocr, ocr: true };
  }
  return { sections, ocr: false };
}
