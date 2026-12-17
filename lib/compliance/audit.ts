/**
 * §69.4 / §69.5 (Decision A2): Compliance Audit Service (`audit_events` facade over tamper-evident
 * `DocumentAudit` / `doc_audits`), with automatic PII redaction and CSV/JSON export helpers.
 */
import mongoose from "mongoose";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { appendAudit, type AuditActor } from "@/lib/audit/chain";

const PII_KEY_PATTERN = /^(?:pan|aadhaar|aadhar|bankaccount|accountnumber|ifsc|password|passhash|token|secret|apikey|api_key|authorization|salary|netpay|grosspay|phone|mobile|email|prompttext|prompt)$/i;
const PAN_VALUE_PATTERN = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const AADHAAR_VALUE_PATTERN = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const EMAIL_VALUE_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function maskStringValue(val: string, keyHint?: string): string {
  if (keyHint && PII_KEY_PATTERN.test(keyHint.replace(/[^a-z0-9_]/gi, ""))) {
    const trimmed = val.trim();
    if (!trimmed) return "";
    if (trimmed.length <= 4) return "****";
    return `${"*".repeat(Math.min(8, trimmed.length - 4))}${trimmed.slice(-4)}`;
  }
  return val
    .replace(PAN_VALUE_PATTERN, "[REDACTED_PAN]")
    .replace(AADHAAR_VALUE_PATTERN, "[REDACTED_AADHAAR]")
    .replace(EMAIL_VALUE_PATTERN, "[REDACTED_EMAIL]");
}

/** Recursively masks PII-tagged keys and inline sensitive identifiers before storing or logging. */
export function redactPii<T>(input: T, seen = new WeakSet<object>()): T {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return maskStringValue(input) as unknown as T;
  if (typeof input !== "object") return input;
  if (input instanceof Date || input instanceof mongoose.Types.ObjectId) return input;
  if (seen.has(input as object)) return "[Circular]" as unknown as T;
  seen.add(input as object);

  if (Array.isArray(input)) {
    return input.map((item) => redactPii(item, seen)) as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (PII_KEY_PATTERN.test(key.replace(/[^a-z0-9_]/gi, ""))) {
      if (value === null || value === undefined) {
        out[key] = value;
      } else if (typeof value === "string") {
        out[key] = maskStringValue(value, key);
      } else if (typeof value === "number") {
        out[key] = "[REDACTED]";
      } else {
        out[key] = "[REDACTED]";
      }
    } else {
      out[key] = redactPii(value, seen);
    }
  }
  return out as T;
}

export interface AuditEventView {
  _id: string;
  tenantId: string;
  seq: number | null;
  at: string;
  actor: AuditActor;
  action: string;
  entity: {
    type: string;
    id: string;
    ref: string | null;
  };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  requestId?: string;
  ip?: string;
  userAgent?: string;
  aiActionId?: string;
  prevHash?: string;
  hash?: string;
}

export function toAuditEventView(row: Record<string, any>): AuditEventView {
  return {
    _id: String(row._id),
    tenantId: String(row.tenantId),
    seq: typeof row.seq === "number" ? row.seq : null,
    at: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    actor: {
      kind: row.actor?.kind ?? "system",
      id: String(row.actor?.id ?? "system"),
      ...(row.actor?.name ? { name: String(row.actor.name) } : {}),
    },
    action: String(row.action),
    entity: {
      type: String(row.docType),
      id: String(row.docId),
      ref: row.docNumber ? String(row.docNumber) : null,
    },
    ...(row.before ? { before: row.before } : {}),
    ...(row.after ? { after: row.after } : {}),
    ...(row.requestId ? { requestId: String(row.requestId) } : {}),
    ...(row.ip ? { ip: String(row.ip) } : {}),
    ...(row.userAgent ? { userAgent: String(row.userAgent) } : {}),
    ...(row.aiActionId ? { aiActionId: String(row.aiActionId) } : {}),
    ...(row.prevHash ? { prevHash: String(row.prevHash) } : {}),
    ...(row.hash ? { hash: String(row.hash) } : {}),
  };
}

export async function recordComplianceAudit(input: {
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
  const safeBefore = input.before ? redactPii(input.before) : undefined;
  const safeAfter = input.after ? redactPii(input.after) : undefined;
  const safeReason = input.reason ? redactPii(input.reason) : undefined;
  return appendAudit({
    ...input,
    ...(safeBefore ? { before: safeBefore } : {}),
    ...(safeAfter ? { after: safeAfter } : {}),
    ...(safeReason ? { reason: safeReason } : {}),
  });
}

export async function queryAuditEvents(
  tenantId: string,
  filters: {
    entityType?: string;
    entityId?: string;
    action?: string;
    actorId?: string;
    from?: Date;
    to?: Date;
    limit?: number;
  } = {},
): Promise<AuditEventView[]> {
  const q: Record<string, unknown> = { tenantId };
  if (filters.entityType) q.docType = filters.entityType;
  if (filters.entityId && mongoose.isValidObjectId(filters.entityId)) {
    q.docId = new mongoose.Types.ObjectId(filters.entityId);
  }
  if (filters.action) q.action = filters.action;
  if (filters.actorId) q["actor.id"] = filters.actorId;
  if (filters.from || filters.to) {
    q.createdAt = {
      ...(filters.from ? { $gte: filters.from } : {}),
      ...(filters.to ? { $lte: filters.to } : {}),
    };
  }
  const limit = Math.max(1, Math.min(500, Math.trunc(filters.limit ?? 100)));
  const rows = await DocumentAudit.find(q)
    .sort({ seq: -1, createdAt: -1 })
    .limit(limit)
    .lean<Array<Record<string, any>>>();
  return rows.map(toAuditEventView);
}

/**
 * §69.5 (CMP-18): Export full matching compliance audit trail in chronological sequence batches
 * (removes the silent 500-row query cap on exports).
 */
export async function exportAuditEvents(
  tenantId: string,
  filters: {
    entityType?: string;
    entityId?: string;
    action?: string;
    actorId?: string;
    from?: Date;
    to?: Date;
    maxRows?: number;
  } = {},
): Promise<{ events: AuditEventView[]; truncated: boolean }> {
  const q: Record<string, unknown> = { tenantId };
  if (filters.entityType) q.docType = filters.entityType;
  if (filters.entityId && mongoose.isValidObjectId(filters.entityId)) {
    q.docId = new mongoose.Types.ObjectId(filters.entityId);
  }
  if (filters.action) q.action = filters.action;
  if (filters.actorId) q["actor.id"] = filters.actorId;
  if (filters.from || filters.to) {
    q.createdAt = {
      ...(filters.from ? { $gte: filters.from } : {}),
      ...(filters.to ? { $lte: filters.to } : {}),
    };
  }
  const cap = Math.max(1, Math.min(100_000, Math.trunc(filters.maxRows ?? 50_000)));
  const rows = await DocumentAudit.find(q)
    .sort({ seq: -1, createdAt: -1 })
    .limit(cap + 1)
    .lean<Array<Record<string, any>>>();
  const truncated = rows.length > cap;
  const sliced = truncated ? rows.slice(0, cap) : rows;
  return { events: sliced.map(toAuditEventView), truncated };
}

export function auditEventsToCsv(events: AuditEventView[]): string {
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["seq", "at", "actorKind", "actorId", "actorName", "action", "entityType", "entityId", "entityRef", "requestId", "aiActionId", "hash"];
  const lines = [
    header.join(","),
    ...events.map((e) =>
      [
        e.seq ?? "",
        e.at,
        e.actor.kind,
        e.actor.id,
        e.actor.name ?? "",
        e.action,
        e.entity.type,
        e.entity.id,
        e.entity.ref ?? "",
        e.requestId ?? "",
        e.aiActionId ?? "",
        e.hash ?? "",
      ]
        .map(esc)
        .join(","),
    ),
  ];
  return lines.join("\n");
}

