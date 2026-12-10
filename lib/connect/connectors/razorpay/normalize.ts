/** Razorpay object → canonical events. Pure (AC-INT-01b): no models, db or network. Razorpay amounts are already paise. */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  const d = (obj.data ?? {}) as Record<string, any>;
  if (obj.objectType !== "payment" || !["captured", "failed"].includes(d.status)) return [];
  return [{
    type: d.status === "captured" ? "payment.captured" : "payment.failed",
    ...ctx,
    source: { provider: "razorpay", objectType: "payment", objectId: obj.objectId, eventId: obj.eventId },
    occurredAt: typeof d.created_at === "number" ? new Date(d.created_at * 1000).toISOString() : (obj.occurredAt ?? ""),
    amountMinor: Number.isSafeInteger(d.amount) ? d.amount : null,
    currency: Number.isSafeInteger(d.amount) ? String(d.currency ?? "INR").toUpperCase() : null,
    fields: { orderId: d.order_id ?? null, invoiceId: d.invoice_id ?? null, method: d.method ?? null, feeMinor: d.fee ?? null, taxMinor: d.tax ?? null },
  }];
}
