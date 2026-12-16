import { env } from "../../config/env";

export interface DocDates {
  originalName: string;
  version?: string | null;
  effectiveDate?: Date | null;
  validUntil?: Date | null;
}

export interface DocAge {
  status: "ok" | "old" | "expired";
  /** Short label for the document list, e.g. "v3 · from 2023" */
  label: string;
  /** Warning shown with answers that use the document; null when it is current */
  warning: string | null;
}

const fmt = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** A year written in the file name or version ("HR Policy 2023.pdf", "FY2022-23"): the latest plausible one. */
export function yearInName(text: string, now = new Date()) {
  const years = (text.match(/(?<!\d)(19[89]\d|20\d\d)(?!\d)/g) ?? []).map(Number).filter((y) => y <= now.getUTCFullYear());
  return years.length ? Math.max(...years) : null;
}

/** How current a knowledge-base document is: expired (past valid-until), old (older than DOC_STALE_MONTHS) or ok. */
export function docAge(doc: DocDates, now = new Date()): DocAge {
  const parts: string[] = [];
  if (doc.version) parts.push(doc.version.startsWith("v") || doc.version.includes(" ") ? doc.version : `v${doc.version}`);

  // When it took effect: the date set by the owner, else the year in the version or file name.
  let from: Date | null = doc.effectiveDate ?? null;
  let fromLabel = from ? fmt(from) : "";
  if (!from) {
    const year = yearInName(`${doc.version ?? ""} ${doc.originalName}`, now);
    if (year) {
      from = new Date(Date.UTC(year, 11, 31)); // end of that year: the most generous reading
      fromLabel = String(year);
    }
  }
  if (fromLabel) parts.push(`from ${fromLabel}`);
  if (doc.validUntil) parts.push(`valid until ${fmt(doc.validUntil)}`);
  const label = parts.join(" · ");

  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (doc.validUntil && doc.validUntil < today) {
    return { status: "expired", label, warning: `"${doc.originalName}" was valid only until ${fmt(doc.validUntil)}. It has expired; please check the current version.` };
  }
  // A valid-until date in the future means the owner confirmed it is current.
  if (from && !doc.validUntil && env.DOC_STALE_MONTHS > 0) {
    const months = (today.getUTCFullYear() - from.getUTCFullYear()) * 12 + (today.getUTCMonth() - from.getUTCMonth());
    if (months >= env.DOC_STALE_MONTHS) {
      return { status: "old", label, warning: `"${doc.originalName}" is from ${fromLabel}. It may be outdated; please confirm it is still current.` };
    }
  }
  return { status: "ok", label, warning: null };
}
