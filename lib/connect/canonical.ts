/**
 * §64.4 canonical events: the only thing the rest of Aupulens sees from a connector. Versioned: adding a type
 * is a reviewed change because it needs a posting rule (§64.6). Pure: no models, no I/O.
 */
export const CANONICAL_VERSION = 1;

export const CANONICAL_TYPES = [
  "payment.captured", "payment.failed", "fee.charged", "refund.created", "refund.failed",
  "dispute.opened", "dispute.closed", "payout.paid", "payout.failed", "bank.line",
  "order.placed", "order.cancelled", "order.fulfilled", "marketplace.settlement",
  "payroll.run.finalized", "tax.document", "message.received", "email.received",
  "lead.received", "approval.decided",
] as const;
export type CanonicalType = (typeof CANONICAL_TYPES)[number];

export type CanonicalEvent = {
  type: CanonicalType;
  tenantId: string;
  entityId: string;
  connectionId: string;
  source: { provider: string; objectType: string; objectId: string; eventId: string | null };
  /** Provider time, ISO 8601 (periods bucket it by IST day). */
  occurredAt: string;
  /** Integer minor units (paise / cents); null for events with no money. */
  amountMinor: number | null;
  /** ISO 4217, upper case; null when amountMinor is null. */
  currency: string | null;
  /** Typed per canonical type; never card numbers, full bank account numbers or PAN (§64.9). */
  fields: Record<string, string | number | boolean | null>;
};

const isType = (t: unknown): t is CanonicalType => typeof t === "string" && (CANONICAL_TYPES as readonly string[]).includes(t);

/** Problems with one event (empty when valid). */
export function canonicalEventProblems(e: CanonicalEvent): string[] {
  const p: string[] = [];
  if (!isType(e?.type)) p.push(`unknown canonical type ${String(e?.type)}`);
  for (const k of ["tenantId", "entityId", "connectionId"] as const) if (typeof e?.[k] !== "string" || !e[k]) p.push(`${k} missing`);
  const s = e?.source;
  if (!s || !s.provider || !s.objectType || !s.objectId) p.push("source needs provider, objectType and objectId");
  if (typeof e?.occurredAt !== "string" || Number.isNaN(Date.parse(e.occurredAt))) p.push("occurredAt must be an ISO date");
  if (e?.amountMinor !== null && !Number.isSafeInteger(e?.amountMinor)) p.push("amountMinor must be an integer (minor units) or null");
  if ((e?.amountMinor === null) !== (e?.currency === null)) p.push("currency is given exactly when amountMinor is");
  if (e?.currency !== null && !/^[A-Z]{3}$/.test(String(e?.currency))) p.push("currency must be ISO 4217 upper case");
  if (!e?.fields || typeof e.fields !== "object") p.push("fields must be an object");
  return p;
}
