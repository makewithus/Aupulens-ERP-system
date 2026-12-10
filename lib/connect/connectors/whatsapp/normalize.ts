/** WhatsApp object → canonical events. Pure (AC-INT-01b). No money; the sender's number is not copied (PII stays in the raw body). */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "message") return [];
  const d = (obj.data ?? {}) as Record<string, any>;
  return [{
    type: "message.received",
    ...ctx,
    source: { provider: "whatsapp", objectType: "message", objectId: obj.objectId, eventId: obj.eventId },
    occurredAt: obj.occurredAt ?? "",
    amountMinor: null,
    currency: null,
    fields: { messageType: d.type ?? null },
  }];
}
