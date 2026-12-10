/** Stripe object → canonical events. Pure (AC-INT-01b). Stripe amounts are already in minor units. */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  const d = (obj.data ?? {}) as Record<string, any>;
  const captured = d.status === "succeeded" && d.captured !== false;
  if (obj.objectType !== "charge" || !(captured || d.status === "failed")) return [];
  return [{
    type: captured ? "payment.captured" : "payment.failed",
    ...ctx,
    source: { provider: "stripe", objectType: "charge", objectId: obj.objectId, eventId: obj.eventId },
    occurredAt: typeof d.created === "number" ? new Date(d.created * 1000).toISOString() : (obj.occurredAt ?? ""),
    amountMinor: Number.isSafeInteger(d.amount) ? d.amount : null,
    currency: Number.isSafeInteger(d.amount) && d.currency ? String(d.currency).toUpperCase() : null,
    fields: { paymentIntentId: d.payment_intent ?? null, invoiceId: d.invoice ?? null, cardLast4: d.payment_method_details?.card?.last4 ?? null },
  }];
}
