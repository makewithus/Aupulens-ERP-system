import crypto from "node:crypto";
import type {
  CommandCheck,
  DraftPreviewLine,
  DraftResult,
} from "./types";

/**
 * Pure deterministic preview hashing and code-generated readback helpers (zero DB imports
 * so pure unit tests & CI eval gates run cleanly without MONGODB_URI).
 */

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (val instanceof Date) return JSON.stringify(val.toISOString());
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined && typeof obj[k] !== "function")
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function canonicalPreviewHash(input: {
  commandId: string;
  draft: Record<string, unknown>;
  event?: Record<string, unknown>;
  lines: DraftPreviewLine[];
}): string {
  return crypto
    .createHash("sha256")
    .update(
      canonicalJson({
        commandId: input.commandId,
        draft: input.draft,
        event: input.event
          ? {
              type: input.event.type,
              version: input.event.version ?? 1,
              occurredAt: input.event.occurredAt,
              payload: input.event.payload,
            }
          : null,
        lines: input.lines.map((l) => ({
          accountId: String(l.accountId),
          debitMinor: l.debitMinor,
          creditMinor: l.creditMinor,
          partnerId: l.partnerId ? String(l.partnerId) : null,
        })),
      }),
    )
    .digest("hex");
}

function fmtInrMinor(minor: number): string {
  return `₹${(minor / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function buildCodeReadback(input: {
  commandId: string;
  draftResult: DraftResult;
  lines: DraftPreviewLine[];
  checks: CommandCheck[];
}): string {
  if (input.draftResult.readOnlyAnswer?.answer) {
    return input.draftResult.readOnlyAnswer.answer;
  }

  const parts: string[] = [input.draftResult.subject.label];
  if (input.lines.length > 0) {
    const lineSummary = input.lines
      .map((l) => {
        const side = l.debitMinor > 0 ? `Dr ${fmtInrMinor(l.debitMinor)}` : `Cr ${fmtInrMinor(l.creditMinor)}`;
        return `${side} ${l.accountName}`;
      })
      .join("; ");
    parts.push(`Entries: ${lineSummary}.`);
  }

  const highlights = input.checks.filter((c) => c.severity === "block" || c.severity === "warn" || c.code.startsWith("TDS_"));
  if (highlights.length > 0) {
    parts.push(`Checks: ${highlights.map((c) => c.message).join(" ")}`);
  }

  return parts.join(" ");
}

