/** Outlook / Microsoft 365 object → canonical events. Pure (AC-INT-01b). */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "message") return [];
  const d = (obj.data ?? {}) as Record<string, any>;
  const attachments = Array.isArray(d.attachments) ? d.attachments : [];
  const hasPdfBill = attachments.some((a: any) => String(a?.contentType ?? a?.mimeType ?? "").toLowerCase().includes("pdf") || /\.pdf$/i.test(String(a?.name ?? a?.filename ?? "")));
  return [
    {
      type: "email.received",
      ...ctx,
      source: { provider: "outlook", objectType: "message", objectId: obj.objectId, eventId: obj.eventId },
      occurredAt: obj.occurredAt ?? "",
      amountMinor: null,
      currency: null,
      fields: {
        channel: "outlook",
        conversationId: d.conversationId ? String(d.conversationId) : null,
        mailboxRole: d.mailboxRole ? String(d.mailboxRole) : "other",
        hasAttachment: Boolean(d.hasAttachments) || attachments.length > 0,
        attachmentCount: attachments.length,
        hasPdfBill,
        matchedPartyId: d.matchedPartyId ? String(d.matchedPartyId) : null,
      },
    },
  ];
}

