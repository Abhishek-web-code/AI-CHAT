import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { AppError } from "../../middlewares/error.middleware";

import type { DocumentAttachment } from "./chat-documents";

export interface ImageAttachment {
  kind?: "image"; // older records have no kind
  file: string; // "<uuid>.<ext>"
  mimeType: string;
}

export type Attachment = ImageAttachment | DocumentAttachment;
export const isImage = (a: Attachment): a is ImageAttachment => a.kind !== "document";
export const isDocument = (a: Attachment): a is DocumentAttachment => a.kind === "document";

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_BYTES = 4 * 1024 * 1024; // Groq's limit for base64 images
const FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|gif|pdf|docx|txt|md|csv|xlsx)$/;

const dirFor = (sessionId: number) => path.resolve(env.UPLOAD_DIR, "chat", String(sessionId));

export async function saveImages(sessionId: number, dataUrls: string[]): Promise<ImageAttachment[]> {
  const out: ImageAttachment[] = [];
  if (!dataUrls.length) return out;
  await fs.mkdir(dirFor(sessionId), { recursive: true });
  for (const url of dataUrls) {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(url);
    if (!m) throw new AppError(400, "Images must be PNG, JPEG, WEBP or GIF");
    const bytes = Buffer.from(m[2], "base64");
    if (bytes.length > MAX_BYTES) throw new AppError(400, "Each image must be under 4 MB");
    const file = `${crypto.randomUUID()}.${EXT[m[1]]}`;
    await fs.writeFile(path.join(dirFor(sessionId), file), bytes);
    out.push({ kind: "image", file, mimeType: m[1] });
  }
  return out;
}

export function filePath(sessionId: number, file: string) {
  if (!FILE_RE.test(file)) throw new AppError(404, "Attachment not found");
  return path.join(dirFor(sessionId), file);
}

export async function toDataUrl(sessionId: number, a: ImageAttachment) {
  const bytes = await fs.readFile(filePath(sessionId, a.file));
  return `data:${a.mimeType};base64,${bytes.toString("base64")}`;
}

export function parseAttachments(raw: string | null | undefined): Attachment[] {
  try {
    return raw ? (JSON.parse(raw) as Attachment[]) : [];
  } catch {
    return [];
  }
}

export async function deleteSessionFiles(sessionId: number) {
  await fs.rm(dirFor(sessionId), { recursive: true, force: true });
}
