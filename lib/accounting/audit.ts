import type mongoose from "mongoose";
import AccountingAuditLog, { type IAccountingAuditLog } from "@/models/finance/AccountingAuditLog";

export type AuditSource = IAccountingAuditLog["source"];

export type AuditEntry = Pick<IAccountingAuditLog, "tenantId" | "entityType" | "action" | "source"> & {
  entityId: unknown;
  actorId?: unknown;
  before?: unknown;
  after?: unknown;
  requestId?: string | null;
};

/** Plain JSON snapshot of a document, so later edits to it cannot change the logged value. */
export const snapshot = (doc: any) => (doc == null ? undefined : JSON.parse(JSON.stringify(typeof doc.toObject === "function" ? doc.toObject() : doc)));

/** Request id for correlation: our own header if a proxy set one, else Vercel's. */
export const requestIdOf = (req?: Request | null) => req?.headers.get("x-request-id") ?? req?.headers.get("x-vercel-id") ?? undefined;

/**
 * Appends one audit record. Pass the posting session so the record commits or aborts with the change.
 * Failures propagate: a change that cannot be audited must not be saved (the trail cannot be switched off).
 */
export async function writeAccountingAudit(entry: AuditEntry, session?: mongoose.ClientSession | null) {
  const doc = {
    ...entry,
    entityId: String(entry.entityId),
    actorId: entry.actorId ? String(entry.actorId) : undefined,
    before: snapshot(entry.before),
    after: snapshot(entry.after),
    requestId: entry.requestId ?? undefined,
  };
  await AccountingAuditLog.create([doc], session ? { session } : {});
}
