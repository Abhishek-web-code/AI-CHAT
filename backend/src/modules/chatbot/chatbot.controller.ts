import type { Request, Response } from "express";
import * as chat from "./chatbot.service";
import { toId } from "../../utils/id";
import fs from "fs/promises";
import { filePath } from "./attachments";
import { processChatDocument, type DocumentAttachment } from "./chat-documents";
import { giveFeedback } from "../verified/verified.service";
import type { FeedbackReason } from "./chatbot.schema";

const sid = (req: Request) => toId(req.params.sessionId, "session id");

export async function createSession(req: Request, res: Response) {
  const session = await chat.createSession(req.user!.id, req.body.title, req.body.knowledgeBaseId);
  res.status(201).json({ success: true, data: session });
}

export async function listSessions(req: Request, res: Response) {
  res.json({ success: true, data: await chat.listSessions(req.user!.id) });
}

export async function updateSession(req: Request, res: Response) {
  res.json({ success: true, data: await chat.updateSession(req.user!.id, sid(req), req.body) });
}

export async function getMessages(req: Request, res: Response) {
  res.json({ success: true, data: await chat.getMessages(req.user!.id, sid(req)) });
}

/** Upload files to use in this chat; each is processed (text, OCR, embeddings) before responding. */
export async function uploadFiles(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[]) ?? [];
  try {
    await chat.getOwnedSession(req.user!.id, sid(req));
  } catch (err) {
    await Promise.all(files.map((f) => fs.rm(f.path, { force: true })));
    throw err;
  }
  if (!files.length) return res.status(400).json({ success: false, message: "No files uploaded (form field name: files)" });

  const data: DocumentAttachment[] = [];
  const errors: { name: string; message: string }[] = [];
  for (const f of files) {
    try {
      data.push(await processChatDocument(sid(req), f));
    } catch (err) {
      errors.push({ name: f.originalname, message: (err as Error).message });
    }
  }
  res.status(data.length ? 201 : 422).json({ success: data.length > 0, data, errors, message: errors[0]?.message });
}

export async function getAttachment(req: Request, res: Response) {
  await chat.getOwnedSession(req.user!.id, sid(req));
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.sendFile(filePath(sid(req), String(req.params.file)), (err) => {
    if (err && !res.headersSent) res.status(404).json({ success: false, message: "Attachment not found" });
  });
}

/** 👍/👎 on an answer, optionally with the correct answer (becomes a verified answer). */
export async function feedback(req: Request, res: Response) {
  const { rating, correction, reason } = req.body as { rating: "up" | "down" | null; correction?: string; reason?: FeedbackReason };
  res.json({ success: true, data: await giveFeedback(req.user!, toId(req.params.messageId, "message id"), rating, correction, reason) });
}

export async function deleteSession(req: Request, res: Response) {
  await chat.deleteSession(req.user!.id, sid(req));
  res.status(204).end();
}

export async function sendMessage(req: Request, res: Response) {
  const { content, stream, images, documents } = req.body as { content: string; stream: boolean; images: string[]; documents: string[] };

  if (!stream) {
    const message = await chat.sendMessage(req.user!.id, sid(req), content, images, documents);
    return res.json({ success: true, data: message });
  }

  // Server-Sent Events: "data: {delta}" chunks, then "event: done".
  const gen = chat.streamMessage(req.user!.id, sid(req), content, images, documents);
  let started = false;
  try {
    let step = await gen.next();
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    started = true;
    while (!step.done) {
      const v = step.value;
      if (typeof v === "string") res.write(`data: ${JSON.stringify({ delta: v })}\n\n`);
      // "status": a short note to show while working; "replace": a corrected answer replaces the text so far
      else if ("status" in v) res.write(`event: status\ndata: ${JSON.stringify(v)}\n\n`);
      else res.write(`event: replace\ndata: ${JSON.stringify({ content: v.replace })}\n\n`);
      step = await gen.next();
    }
    res.write(`event: done\ndata: ${JSON.stringify(step.value)}\n\n`);
    res.end();
  } catch (err) {
    if (!started) throw err; // let the error middleware respond
    const msg = (err as { status?: number })?.status === 429
      ? "AI usage limit reached for now. Please try again in a few minutes."
      : "Something went wrong while generating the reply.";
    console.error(err);
    res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
    res.end();
  }
}
