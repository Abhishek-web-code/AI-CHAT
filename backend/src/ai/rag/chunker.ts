export interface Section {
  text: string;
  page?: number;
}

export interface Chunk {
  content: string;
  page?: number;
}

const CHUNK_SIZE = 1000; // characters
const OVERLAP = 150;

function normalize(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** Splits text into ~CHUNK_SIZE pieces, preferring paragraph/sentence boundaries. */
function splitText(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const breakAt = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". "), window.lastIndexOf("। "));
      if (breakAt > CHUNK_SIZE * 0.5) end = start + breakAt + 1;
    }
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return out;
}

export function chunkSections(sections: Section[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const s of sections) {
    const text = normalize(s.text);
    if (!text) continue;
    for (const content of splitText(text)) chunks.push({ content, page: s.page });
  }
  return chunks;
}
