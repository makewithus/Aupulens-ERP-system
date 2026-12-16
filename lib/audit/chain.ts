import mongoose from "mongoose";
import DocumentAudit, { AuditChainHead } from "@/models/shared/DocumentAudit";
import { AUDIT_GENESIS, auditHash } from "@/lib/audit/hash";

/**
 * SEC-01 (FTG p. 55): hash-chained audit log on `doc_audits`. Rows are chained by the DocumentAudit save hook;
 * `appendAudit` is the writer for non-kernel changes (postings, reversals, COA, periods), `verifyAuditChain` the checker.
 */

export type AuditActor = { kind: "user" | "agent" | "system"; id: string; name?: string };
export const SYSTEM_ACTOR: AuditActor = { kind: "system", id: "system" };

export async function appendAudit(input: {
  tenantId: string;
  objectType: string;
  objectId: unknown;
  action: string;
  actor?: AuditActor | null;
  fromState?: string | null;
  toState?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  docNumber?: string;
  agent?: Record<string, unknown>;
  undoOf?: unknown;
  reasonCode?: string;
  requestId?: string;
  ip?: string;
  userAgent?: string;
  aiActionId?: unknown;
  session?: mongoose.ClientSession | null;
}) {
  const docId = mongoose.isValidObjectId(input.objectId) ? new mongoose.Types.ObjectId(String(input.objectId)) : null;
  if (!docId) throw new Error(`appendAudit: ${input.objectType} id must be an ObjectId.`);
  const aiActionId = input.aiActionId && mongoose.isValidObjectId(input.aiActionId)
    ? new mongoose.Types.ObjectId(String(input.aiActionId))
    : undefined;
  const row = {
    tenantId: input.tenantId,
    docType: input.objectType,
    docId,
    action: input.action,
    fromState: input.fromState ?? null,
    toState: input.toState ?? input.action,
    actor: input.actor?.id ? input.actor : SYSTEM_ACTOR,
    ...(input.docNumber ? { docNumber: input.docNumber } : {}),
    ...(input.before ? { before: input.before } : {}),
    ...(input.after ? { after: input.after } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.undoOf ? { undoOf: input.undoOf } : {}),
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.ip ? { ip: input.ip } : {}),
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    ...(aiActionId ? { aiActionId } : {}),
  };
  const [doc] = await DocumentAudit.create([row], input.session ? { session: input.session } : {});
  return doc;
}

/** Actor of a request session user, for appendAudit. */
export function userActor(user: { id?: unknown; _id?: unknown; name?: unknown; email?: unknown } | null | undefined): AuditActor {
  const id = String(user?.id ?? user?._id ?? "");
  if (!id) return SYSTEM_ACTOR;
  const name = typeof user?.name === "string" ? user.name : typeof user?.email === "string" ? user.email : undefined;
  return { kind: "user", id, ...(name ? { name } : {}) };
}

/** COA rows (SEC-01): the fields a reviewer needs to see what changed on an account. */
export function accountSnapshot(a: Record<string, any> | null | undefined): Record<string, unknown> | undefined {
  if (!a) return undefined;
  return { code: a.accountCode ?? a.code, name: a.accountName ?? a.name, accountClass: a.accountClass, status: a.status, parentAccountId: a.parentAccountId, watchlist: a.watchlist };
}

export type ChainReport = { tenantId: string; ok: boolean; checked: number; headSeq: number; brokenAt?: number; reason?: string };

/**
 * Walks chained rows in seq order: seq contiguous, prevHash = previous hash, hash recomputes, last row = head.
 * `tail` checks only the last N rows (the hourly monitor); the daily job checks the whole chain.
 */
export async function verifyAuditChain(tenantId: string, options: { tail?: number } = {}): Promise<ChainReport> {
  const head = await AuditChainHead.findById(tenantId).lean();
  const headSeq = head?.seq ?? 0;
  const fromSeq = options.tail ? Math.max(1, headSeq - options.tail + 1) : 1;
  let prev: { seq: number; hash: string } = { seq: 0, hash: AUDIT_GENESIS };
  if (fromSeq > 1) {
    const p = await DocumentAudit.findOne({ tenantId, seq: fromSeq - 1 }, "seq hash").lean<{ seq: number; hash: string } | null>();
    if (!p) return { tenantId, ok: false, checked: 0, headSeq, brokenAt: fromSeq - 1, reason: "missing row" };
    prev = p;
  }
  let checked = 0;
  const fail = (brokenAt: number, reason: string): ChainReport => ({ tenantId, ok: false, checked, headSeq, brokenAt, reason });
  const cursor = DocumentAudit.find({ tenantId, seq: { $gte: fromSeq } }).sort({ seq: 1 }).lean<Record<string, any>>().cursor();
  for await (const row of cursor) {
    if (row.seq !== prev.seq + 1) return fail(prev.seq + 1, "missing row");
    if (row.prevHash !== prev.hash) return fail(row.seq, "prevHash does not match the previous row");
    if (auditHash(row.prevHash, row) !== row.hash) return fail(row.seq, "row content does not match its hash");
    prev = { seq: row.seq, hash: row.hash };
    checked += 1;
  }
  if (prev.seq !== headSeq) return fail(prev.seq + 1, "missing row");
  if (head && prev.hash !== head.hash) return fail(headSeq, "head hash does not match the last row");
  return { tenantId, ok: true, checked, headSeq };
}

/** Daily SEC-01 job: full verification for every tenant that has a chain. */
export async function runAuditChainJob(options: { tenantIds?: string[] } = {}) {
  const { default: connectDB } = await import("@/lib/db");
  await connectDB();
  const tenants = options.tenantIds?.length
    ? options.tenantIds
    : (await AuditChainHead.find({}, "_id").lean()).map((h) => String(h._id));
  const { raiseBooksHealthAlert, resolveBooksHealthAlert } = await import("@/lib/platform/booksHealthAlerts");
  const broken: ChainReport[] = [];
  for (const tenantId of tenants) {
    const r = await verifyAuditChain(tenantId);
    if (r.ok) await resolveBooksHealthAlert(tenantId, "audit_chain");
    else {
      broken.push(r);
      await raiseBooksHealthAlert(tenantId, "audit_chain", "Audit log chain is broken", `Row ${r.brokenAt}: ${r.reason}. A doc_audits row was changed or removed outside the application.`);
    }
  }
  return { tenants: tenants.length, broken: broken.map((b) => `${b.tenantId}@${b.brokenAt}`) };
}
