/** IndiaMART Lead Manager object → canonical lead event. Pure (AC-INT-01b). */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "lead") return [];
  const d = (obj.data ?? {}) as Record<string, any>;
  const qtyParsed = Number.parseFloat(String(d.QUERY_MCAT_NAME ? d.QTY ?? "" : d.QTY ?? "").replace(/[^\d.]/g, ""));
  return [
    {
      type: "lead.received",
      ...ctx,
      source: { provider: "indiamart", objectType: "lead", objectId: obj.objectId, eventId: obj.eventId },
      occurredAt: obj.occurredAt ?? "",
      amountMinor: null,
      currency: null,
      fields: {
        channel: "indiamart",
        productName: d.QUERY_PRODUCT_NAME ? String(d.QUERY_PRODUCT_NAME) : null,
        qtyNumeric: Number.isFinite(qtyParsed) ? qtyParsed : null,
        city: d.SENDER_CITY ? String(d.SENDER_CITY) : null,
        state: d.SENDER_STATE ? String(d.SENDER_STATE) : null,
        queryType: d.QUERY_TYPE ? String(d.QUERY_TYPE) : null,
        hasContactEmail: Boolean(d.SENDER_EMAIL),
        hasPhone: Boolean(d.SENDER_MOBILE),
        senderName: d.SENDER_NAME ? String(d.SENDER_NAME) : null,
        senderEmail: d.SENDER_EMAIL ? String(d.SENDER_EMAIL).trim().toLowerCase() : null,
        senderPhone: d.SENDER_MOBILE ? String(d.SENDER_MOBILE).trim() : null,
      },
    },
  ];
}

