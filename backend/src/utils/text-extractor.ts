import fs from "fs/promises";
import path from "path";
import type { Section } from "../ai/rag/chunker";
import { decode } from "../ai/search/web-search";
import { HTMLElement, Node, parse as parseHtml } from "node-html-parser";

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

/** Containers whose text is at most this long are written as one line ("Price: $649 · Legal Transcription Course"). */
const CARD_MAX_CHARS = 240;
const BLOCK = new Set(["p", "div", "li", "ul", "ol", "tr", "table", "tbody", "thead", "section", "article", "main", "aside", "footer", "header",
  "h1", "h2", "h3", "h4", "h5", "h6", "td", "th", "dl", "dt", "dd", "blockquote", "pre", "figure", "figcaption", "address", "br", "hr"]);
const DROP = "script, style, noscript, svg, template, iframe, form, button, select, nav, [role=navigation], .dropdown-menu, [aria-hidden=true]";

const squash = (t: string) => decode(t).replace(/\s+/g, " ").trim();
const isBlock = (n: Node): n is HTMLElement => n instanceof HTMLElement && BLOCK.has(n.rawTagName?.toLowerCase());

/** The texts of a box's innermost blocks (and loose inline text), in page order. */
function textParts(node: Node): string[] {
  if (!isBlock(node) || !node.childNodes.some(isBlock)) {
    const t = squash(node.text);
    return t ? [t] : [];
  }
  const out: string[] = [];
  let inline = "";
  const flush = () => {
    const t = squash(inline);
    if (t) out.push(t);
    inline = "";
  };
  for (const c of node.childNodes) {
    if (isBlock(c)) {
      flush();
      out.push(...textParts(c));
    } else inline += " " + c.text;
  }
  flush();
  return out;
}

/**
 * Readable text of a web page, one block per line: headings as "## ...", table rows as "a | b", and small boxes
 * (cards) on ONE line, so a price stays next to its course even when the page shows the price above the title.
 * Menus, scripts and forms are dropped; the footer's contact details (address, phone, e-mail) are kept, and so are
 * the facts in the page's structured data (JSON-LD: names, prices, addresses, phone numbers).
 */
export function htmlSections(html: string): Section[] {
  const root = parseHtml(html, { comment: false, blockTextElements: { script: true, style: true, pre: true, noscript: true } });
  const jsonLd = root.querySelectorAll('script[type="application/ld+json"]').map((s) => s.rawText);
  root.querySelectorAll(DROP).forEach((n) => n.remove());

  const body = root.querySelector("body") ?? root;
  const main = body.querySelector("main") ?? body.querySelector("article");
  const useMain = main && squash(main.text).length > 300;
  const footer = body.querySelector("footer");

  const lines: string[] = [];
  const walk = (node: HTMLElement) => {
    const tag = node.rawTagName?.toLowerCase() ?? "";
    if (/^h[1-6]$/.test(tag)) {
      const t = squash(node.text);
      if (t) lines.push("#".repeat(Number(tag[1])) + " " + t);
      return;
    }
    if (tag === "tr") {
      const cells = node.childNodes.filter((c): c is HTMLElement => c instanceof HTMLElement).map((c) => squash(c.text)).filter(Boolean);
      if (cells.length) lines.push(cells.join(" | "));
      return;
    }
    const blocks = node.childNodes.filter((c): c is HTMLElement => c instanceof HTMLElement && BLOCK.has(c.rawTagName?.toLowerCase()));
    const text = squash(node.text);
    // A small box with several parts (card, list item, address block): one line. Only the innermost such box:
    // a row of four course cards gives four lines, not one.
    if (tag && !/^(table|tbody|thead|tfoot)$/.test(tag) && blocks.length && text.length <= CARD_MAX_CHARS && !node.querySelector("h1, h2, table") && !blocks.some((b) => textParts(b).length > 1)) {
      const parts = textParts(node);
      if (parts.length) lines.push(parts.join(" · "));
      return;
    }
    if (!blocks.length) {
      if (text) lines.push(text);
      return;
    }
    // Mixed content: inline text between blocks becomes its own line.
    let inlineText = "";
    const flush = () => {
      const t = squash(inlineText);
      if (t) lines.push(t);
      inlineText = "";
    };
    for (const c of node.childNodes) {
      if (c instanceof HTMLElement && BLOCK.has(c.rawTagName?.toLowerCase())) {
        flush();
        walk(c);
      } else inlineText += " " + c.text;
    }
    flush();
  };

  walk(useMain ? main! : body);
  if (useMain && footer && !main!.querySelector("footer")) {
    lines.push("## Footer");
    walk(footer);
  }

  const facts = jsonLdFacts(jsonLd);
  if (facts.length) lines.push("## Page details", ...facts);

  const title = htmlTitle(html);
  const kept = lines
    .filter((l) => l.replace(/[#|·\s]/g, "").length >= 3)
    // Leftovers of inline JSON / code
    .filter((l) => (l.match(/[{}"\\<>[\]]/g)?.length ?? 0) / l.length < 0.05)
    .filter((l, i, all) => l !== all[i - 1]);
  const text = kept.join("\n");
  return text ? [{ text: title && !text.startsWith("# " + title) ? `# ${title}\n${text}` : text }] : [];
}

/** Readable facts from schema.org JSON-LD: "Course: Legal Transcription Course — price 649 USD", addresses, phones. */
function jsonLdFacts(blocks: string[]): string[] {
  const out: string[] = [];
  const addr = (a: unknown): string => {
    if (!a) return "";
    if (typeof a === "string") return a;
    const o = a as Record<string, string>;
    return [o.streetAddress, o.addressLocality, o.addressRegion, o.postalCode, o.addressCountry && typeof o.addressCountry === "string" ? o.addressCountry : ""]
      .filter(Boolean).join(", ");
  };
  const price = (offers: unknown): string => {
    const list = (Array.isArray(offers) ? offers : offers ? [offers] : []) as Record<string, unknown>[];
    return list.map((o) => (o.price != null ? `${o.price}${o.priceCurrency ? " " + o.priceCurrency : ""}` : "")).filter(Boolean).join(" / ");
  };
  const visit = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || depth > 6 || out.length > 60) return;
    if (Array.isArray(v)) return v.forEach((x) => visit(x, depth + 1));
    const o = v as Record<string, unknown>;
    const type = Array.isArray(o["@type"]) ? (o["@type"] as string[]).join("/") : (o["@type"] as string | undefined);
    if (typeof o.name === "string" && type && !/^(WebPage|WebSite|BreadcrumbList|ListItem|ImageObject|SearchAction|AggregateRating)$/.test(type)) {
      const parts = [`${type}: ${o.name}`];
      const p = price(o.offers);
      if (p) parts.push(`price ${p}`);
      const a = addr(o.address);
      if (a) parts.push(`address ${a}`);
      if (typeof o.telephone === "string") parts.push(`phone ${o.telephone}`);
      if (typeof o.email === "string") parts.push(`email ${o.email}`);
      if (typeof o.description === "string") parts.push(squash(o.description).slice(0, 300));
      out.push(parts.join(" — "));
    }
    for (const [k, x] of Object.entries(o)) if (k !== "offers" && k !== "address") visit(x, depth + 1);
  };
  for (const raw of blocks) {
    try {
      visit(JSON.parse(raw), 0);
    } catch {
      // not valid JSON: skip
    }
  }
  return [...new Set(out)];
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
