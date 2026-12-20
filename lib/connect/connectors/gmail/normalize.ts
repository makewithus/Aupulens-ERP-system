/** Gmail object → canonical events. Pure (AC-INT-01b): no models, no DB, no network, no personal email PII leak. */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "message") return [];
  const d = (obj.data ?? {}) as Record<string, any>;
  const attachments = Array.isArray(d.attachments) ? d.attachments : [];
  const hasPdfBill = attachments.some((a: any) => String(a?.mimeType ?? "").toLowerCase().includes("pdf") || /\.pdf$/i.test(String(a?.filename ?? "")));
  return [
    {
      type: "email.received",
      ...ctx,
      source: { provider: "gmail", objectType: "message", objectId: obj.objectId, eventId: obj.eventId },
      occurredAt: obj.occurredAt ?? "",
      amountMinor: null,
      currency: null,
      fields: {
        channel: "gmail",
        threadId: d.threadId ? String(d.threadId) : null,
        mailboxRole: d.mailboxRole ? String(d.mailboxRole) : "other",
        hasAttachment: attachments.length > 0,
        attachmentCount: attachments.length,
        hasPdfBill,
        // Never trust client-supplied matchedPartyId; match server-side during intake (F39/F45).
        matchedPartyId: null,
      },
    },
  ];
}

