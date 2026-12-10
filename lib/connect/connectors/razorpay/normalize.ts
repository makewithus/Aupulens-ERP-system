/**
 * Razorpay object → canonical events (INT-06). Pure (AC-INT-01b): no models, db or network. Razorpay amounts are
 * already paise. Objects: payment (a payment link's payment carries the link as `_link`, see index.ts parse),
 * refund, dispute, settlement and a settlement recon row (`GET /v1/settlements/recon/combined`, pulled by list()).
 */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

type D = Record<string, any>;
const int = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : null);
const iso = (sec: unknown, fallback: string | null) => (typeof sec === "number" ? new Date(sec * 1000).toISOString() : (fallback ?? ""));
const str = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v));

function event(obj: ProviderObject, ctx: NormCtx, type: CanonicalEvent["type"], d: D, amount: number | null, fields: CanonicalEvent["fields"], objectId = obj.objectId, objectType = obj.objectType): CanonicalEvent {
  return {
    type, ...ctx,
    source: { provider: "razorpay", objectType, objectId, eventId: obj.eventId },
    occurredAt: iso(d.created_at, obj.occurredAt),
    amountMinor: amount,
    currency: amount === null ? null : String(d.currency ?? "INR").toUpperCase(),
    fields,
  };
}

/** Key 1 (§64.7): the Aupulens invoice id our outbound request put in notes (INT-07), on the payment or its link. */
const invoiceRef = (d: D) => str(d.notes?.invoice_id ?? d._link?.notes?.invoice_id);

const DISPUTE_OUTCOME: Record<string, string> = { won: "won", lost: "lost", closed: "lost" };

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  const d = (obj.data ?? {}) as D;
  switch (obj.objectType) {
    case "payment":
      if (!["captured", "failed"].includes(d.status)) return [];
      return [event(obj, ctx, d.status === "captured" ? "payment.captured" : "payment.failed", d, int(d.amount), {
        orderId: str(d.order_id), invoiceId: str(d.invoice_id), method: str(d.method), feeMinor: int(d.fee), taxMinor: int(d.tax),
        invoiceRef: invoiceRef(d), paymentLinkId: str(d._link?.id),
        // Key 3 (§64.7, INT-08): who paid, to resolve one party when keys 1 and 2 give nothing.
        payerEmail: str(d.email), payerPhone: str(d.contact), payerGstin: str(d.notes?.gstin ?? d._link?.notes?.gstin),
      })];
    case "refund":
      if (!["pending", "processed", "failed"].includes(d.status)) return [];
      return [event(obj, ctx, d.status === "failed" ? "refund.failed" : "refund.created", d, int(d.amount), { paymentId: str(d.payment_id) })];
    case "dispute": {
      const outcome = DISPUTE_OUTCOME[d.status];
      if (!outcome && !["open", "under_review", "action_required"].includes(d.status)) return [];
      const amount = int(d.amount_deducted) || int(d.amount);
      return [event(obj, ctx, outcome ? "dispute.closed" : "dispute.opened", d, amount, { paymentId: str(d.payment_id), outcome: outcome ?? null, reason: str(d.reason_code) })];
    }
    case "settlement":
      if (d.status !== "processed") return [];
      return [event(obj, ctx, "payout.paid", d, int(d.amount), { utr: str(d.utr), feesMinor: int(d.fees), taxMinor: int(d.tax) })];
    case "recon_row": {
      // One row per settled item; a payment row's fee (GST included) and tax become one fee.charged for that payment.
      if (d.type !== "payment" || !int(d.fee)) return [];
      const fee = int(d.fee)!;
      return [{
        ...event(obj, ctx, "fee.charged", { ...d, created_at: d.settled_at ?? d.created_at }, fee, { taxMinor: int(d.tax) ?? 0, paymentId: str(d.entity_id), settlementId: str(d.settlement_id), utr: str(d.settlement_utr) }, String(d.entity_id), "payment"),
      }];
    }
    default:
      return [];
  }
}
