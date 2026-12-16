import { z } from "zod";
import { zId } from "../../utils/id";

export const createSessionSchema = z.object({
  title: z.string().trim().max(200).optional(),
  knowledgeBaseId: zId.optional(),
});

export const updateSessionSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  knowledgeBaseId: zId.nullable().optional(),
});

export const FEEDBACK_REASONS = ["wrong_fact", "outdated", "wrong_language", "off_topic", "incomplete", "other"] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

export const feedbackSchema = z.object({
  rating: z.enum(["up", "down"]).nullable(),
  // The right answer; saved as a verified answer for the question that was asked.
  correction: z.string().trim().max(8000).optional(),
  // Why the answer is bad (👎 only)
  reason: z.enum(FEEDBACK_REASONS).optional(),
});

export const sendMessageSchema = z
  .object({
    content: z.string().trim().max(8000).default(""),
    // data URLs: "data:image/png;base64,..."
    images: z.array(z.string().startsWith("data:image/")).max(4, "Up to 4 images per message").default([]),
    // ids returned by POST /sessions/:id/files
    // chat file ids (file names on disk, not database ids)
    documents: z.array(z.string().uuid()).max(5, "Up to 5 files per message").default([]),
    stream: z.boolean().optional().default(false),
  })
  .refine((b) => b.content.length > 0 || b.images.length > 0 || b.documents.length > 0, {
    message: "Message must have text, an image or a file",
    path: ["content"],
  });
