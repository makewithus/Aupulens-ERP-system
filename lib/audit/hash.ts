import { createHash } from "crypto";

/**
 * SEC-01 (FTG p. 55): hash = sha256(prevHash + canonicalJSON(event)). Pure; used by the DocumentAudit save hook
 * and by the chain verifier, so both must see the same canonical form of a row (hydrated or lean).
 */
export const AUDIT_GENESIS = "0".repeat(64);

/** Fields covered by the hash. Adding a field here breaks verification of older rows: add new fields at the end only when hashing them is required. */
export const AUDIT_HASHED_FIELDS = [
  "_id", "tenantId", "seq", "prevHash", "docType", "docId", "docNumber", "action", "fromState", "toState",
  "actor", "approvedBy", "proposalId", "reason", "idempotencyKey", "eventIds", "changedFields", "agent",
  "undoOf", "reasonCode", "before", "after", "createdAt",
] as const;

function normalize(v: unknown): unknown {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const o = v as Record<string, unknown> & { _bsontype?: string; toHexString?: () => string };
    if (o._bsontype === "ObjectId" && typeof o.toHexString === "function") return o.toHexString();
    if (o._bsontype === "Decimal128" || o._bsontype === "Long") return String(o);
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : normalize(x)));
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      const n = normalize(o[k]);
      if (n !== undefined) out[k] = n;
    }
    // Mongoose minimizes empty objects on save, so `{}` and a missing key must hash the same.
    return Object.keys(out).length ? out : undefined;
  }
  return v;
}

export function canonicalJSON(v: unknown): string {
  return JSON.stringify(normalize(v)) ?? "null";
}

export function auditHash(prevHash: string, row: Record<string, unknown>): string {
  const picked: Record<string, unknown> = {};
  for (const f of AUDIT_HASHED_FIELDS) picked[f] = row[f];
  return createHash("sha256").update(prevHash + canonicalJSON(picked)).digest("hex");
}
