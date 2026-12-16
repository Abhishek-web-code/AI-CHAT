import { z } from "zod";
import { AppError } from "../middlewares/error.middleware";

/** IDs are SQL Server INT IDENTITY values: 1 .. 2147483647. */
const MAX_ID = 2_147_483_647;

/** Parses an id from a URL parameter (or any input); 400 when it is not a positive whole number. */
export function toId(value: unknown, what = "id"): number {
  const s = String(value ?? "").trim();
  const n = /^\d{1,10}$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_ID) throw new AppError(400, `Invalid ${what}: must be a positive number`);
  return n;
}

/** Zod schema for an id in a request body; accepts 12 or "12". */
export const zId = z.coerce.number().int().positive().max(MAX_ID);
