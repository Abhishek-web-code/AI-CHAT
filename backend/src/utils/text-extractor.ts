import fs from "fs/promises";
import path from "path";
import type { Section } from "../ai/rag/chunker";
import { decode } from "../ai/search/web-search";

export const SUPPORTED_EXTENSIONS = [".pdf", ".docx", ".pptx", ".txt", ".md", ".csv", ".xlsx"];
/** Pictures (photos of notices, scanned pages, slides as images): read with the vision model. Knowledge bases only. */
export const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];
export const KB_EXTENSIONS = [...SUPPORTED_EXTENSIONS, ...IMAGE_EXTENSIONS];

export async function extractText(filePath: string, originalName: string): Promise<Section[]> {
  const ext = path.extname(originalName).toLowerCase();

  switch (ext) {
    case ".pdf": {
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: await fs.readFile(filePath) });
      try {
        const result = await parser.getText();
        if (result.pages?.length) return result.pages.map((p) => ({ text: p.text, page: p.num }));
        return [{ text: result.text }];
      } finally {
        await parser.destroy();
      }
    }

    case ".docx": {
      const mammoth = await import("mammoth");
      const { value } = await mammoth.extractRawText({ path: filePath });
      return [{ text: value }];
    }

    case ".pptx":
      return pptxSections(filePath);

    case ".xlsx": {
      const ExcelJS = (await import("exceljs")).default;
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(filePath);
      const sections: Section[] = [];
      wb.eachSheet((sheet) => {
        let headers: string[] = [];
        const lines: string[] = [];
        sheet.eachRow((row, rowNum) => {
          const values = (row.values as unknown[]).slice(1).map((v) => cellText(v));
          if (rowNum === 1) {
            headers = values;
            return;
          }
          // "Header: value" pairs keep each row self-describing for retrieval
          const line = values.map((v, i) => (v ? `${headers[i] || `Col${i + 1}`}: ${v}` : "")).filter(Boolean).join(" | ");
          if (line) lines.push(line);
        });
        if (lines.length) sections.push({ text: `Sheet: ${sheet.name}\n${lines.join("\n")}` });
      });
      return sections;
    }

    // Saved web pages (URL import). Not offered for upload.
    case ".html":
      return htmlSections(await fs.readFile(filePath, "utf8"));

    case ".txt":
    case ".md":
    case ".csv":
      return [{ text: await fs.readFile(filePath, "utf8") }];

    default:
      throw new Error(`Unsupported file type: ${ext}`);
  }
}

function cellText(v: unknown): string {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    const o = v as { text?: string; result?: unknown; richText?: { text: string }[] };
    if (o.richText) return o.richText.map((r) => r.text).join("");
    if (o.text) return String(o.text);
    if (o.result != null) return String(o.result);
    return "";
  }
  return String(v).trim();
}

const inline = (html: string) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** The page's <title>, or "" when it has none. */
export function htmlTitle(html: string) {
  return inline(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").slice(0, 200);
}

/**
 * Readable text of a web page: the <main>/<article> part when there is one, without menus,
 * scripts, headers and footers; one paragraph, heading, list item or table row per line.
 */
export function htmlSections(html: string): Section[] {
  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|header|aside|form|button|select)\b[\s\S]*?<\/\1>/gi, " ");
  const main = body.match(/<main\b[\s\S]*?<\/main>/i)?.[0] ?? body.match(/<article\b[\s\S]*?<\/article>/i)?.[0];
  if (main && inline(main).length > 300) body = main;

  const lines = body
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n) => "\n" + "#".repeat(Number(n)) + " ")
    .replace(/<\/?(p|div|li|tr|h[1-6]|br|section|article|table|ul|ol|dd|dt|blockquote|pre|main)\b[^>]*>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .split("\n")
    .map((l) => inline(l).replace(/(\s*\|\s*)+$/, ""))
    .filter((l) => l.replace(/[#|\s]/g, "").length >= 3)
    // Leftovers of inline JSON / code
    .filter((l) => (l.match(/[{}"\\<>[\]]/g)?.length ?? 0) / l.length < 0.05);
  const title = htmlTitle(html);
  const text = lines.join("\n");
  return text ? [{ text: title && !text.startsWith("# " + title) ? `# ${title}\n${text}` : text }] : [];
}

const xmlText = (s: string) => decode(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** Paragraph texts of a slide / notes XML part (<a:p> paragraphs made of <a:t> runs). */
function drawingParagraphs(xml: string) {
  return (xml.match(/<a:p\b[\s\S]*?<\/a:p>/g) ?? [])
    .map((p) => xmlText((p.match(/<a:t\b[^>]*>[\s\S]*?<\/a:t>/g) ?? []).join("")))
    .filter(Boolean);
}

/** PowerPoint: one section per slide (page = slide number) with its text, tables and speaker notes. */
async function pptxSections(filePath: string): Promise<Section[]> {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const slides = Object.keys(zip.files)
    .map((name) => ({ name, n: Number(name.match(/^ppt\/slides\/slide(\d+)\.xml$/)?.[1]) }))
    .filter((s) => s.n)
    .sort((a, b) => a.n - b.n);

  const sections: Section[] = [];
  for (const [i, slide] of slides.entries()) {
    const xml = await zip.file(slide.name)!.async("string");
    const lines = drawingParagraphs(xml);
    // Speaker notes: the notesSlide this slide links to
    const rels = await zip.file(`ppt/slides/_rels/slide${slide.n}.xml.rels`)?.async("string");
    const notesTarget = rels?.match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/)?.[1];
    const notesXml = notesTarget ? await zip.file(`ppt/notesSlides/${notesTarget}`)?.async("string") : undefined;
    // Drop the slide-number placeholder that notes pages repeat
    const notes = notesXml ? drawingParagraphs(notesXml).filter((l) => !/^\d+$/.test(l)) : [];
    if (!lines.length && !notes.length) continue;
    const text = [`Slide ${i + 1}`, ...lines, ...(notes.length ? ["Notes: " + notes.join(" ")] : [])].join("\n");
    sections.push({ text, page: i + 1 });
  }
  return sections;
}
