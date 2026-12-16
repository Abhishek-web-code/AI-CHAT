import crypto from "crypto";
import fs from "fs";
import path from "path";
import multer from "multer";
import { env } from "../config/env";
import { KB_EXTENSIONS, SUPPORTED_EXTENSIONS } from "../utils/text-extractor";
import { AppError } from "./error.middleware";

const uploadDir = path.resolve(env.UPLOAD_DIR);
fs.mkdirSync(uploadDir, { recursive: true });

const makeUpload = (allowed: string[]) => multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) => {
      // multer reads names as latin1; restore UTF-8 (Hindi etc.)
      file.originalname = Buffer.from(file.originalname, "latin1").toString("utf8");
      cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase());
    },
  }),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    const name = Buffer.from(file.originalname, "latin1").toString("utf8");
    const ext = path.extname(name).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new AppError(400, `Unsupported file type "${ext}". Allowed: ${allowed.join(", ")}`));
  },
});

/** Chat attachments (pictures are sent separately, as images). */
export const upload = makeUpload(SUPPORTED_EXTENSIONS);
/** Knowledge base files: documents plus pictures, which are read with the vision model. */
export const kbUpload = makeUpload(KB_EXTENSIONS);
