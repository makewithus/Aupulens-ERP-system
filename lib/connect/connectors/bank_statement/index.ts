/**
 * INT-10 bank statement connector (§64.5 wave 1, D23): file ingress only. Each balanced statement line becomes one
 * `origin: "file"` raw event holding its ProviderObject (`lib/connect/fileIngest.ts`); the worker normalizes it to
 * `bank.line`, which posts J4 only when matched to a posted payout (postingRules). Server only (node:crypto).
 */
import crypto from "node:crypto";
import type { Connector, ProviderEvent } from "@/lib/connect/sdk";
import { normalizeBankStatement, readStatementText, type BankLineObject, type Statement } from "./normalize";

/** One event per line. The id hashes the line with its running balance, so re-uploading an overlapping statement dedupes. */
export function statementEvents(s: Statement): ProviderEvent[] {
  const seen = new Map<string, number>();
  return s.lines.map((l) => {
    const base = [l.date, l.amountMinor, l.balanceMinor ?? "", l.ref, l.narration].join("|");
    const n = (seen.get(base) ?? 0) + 1; // identical lines in one file (no running balance, e.g. MT940) stay distinct
    seen.set(base, n);
    const object: BankLineObject = { ...l, currency: s.currency, format: s.format };
    const objectId = `bl_${crypto.createHash("sha256").update(`${base}|${n}`).digest("hex").slice(0, 32)}`;
    return { eventId: null, type: "bank.line", objectType: "bank_line", objectId, occurredAt: `${l.date}T06:30:00.000Z`, object };
  });
}

export const bankStatement: Connector = {
  manifest: {
    id: "bank_statement", version: "1.0.0", countries: ["IN"], modules: ["finance"], category: "bank",
    auth: { kind: "file" }, ingress: { file: { formats: ["csv", "xls", "xlsx", "mt940", "pdf"] } },
    capabilities: ["statements.read"], rateLimit: { perSecond: 1, burst: 1 }, sensitiveActions: [],
  },
  verify: () => ({ valid: false, reason: "Bank statements arrive by file upload, not by webhook." }),
  /** A CSV or MT940 statement as text; throws StatementError when it does not balance. */
  parse: (req) => statementEvents(readStatementText(req.body)),
  dedupeKey: (e) => `line:${e.objectId}`,
  normalize: normalizeBankStatement,
};
