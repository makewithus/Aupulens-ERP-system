/** Slack / Microsoft Teams app object → canonical events. Pure (AC-INT-01b). */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  const d = (obj.data ?? {}) as Record<string, any>;
  if (obj.objectType === "approval_action") {
    return [
      {
        type: "approval.decided",
        ...ctx,
        source: { provider: "slack_teams", objectType: "approval_action", objectId: obj.objectId, eventId: obj.eventId },
        occurredAt: obj.occurredAt ?? "",
        amountMinor: null,
        currency: null,
        fields: {
          surface: d.surface === "teams" ? "teams" : "slack",
          workItemId: d.workItemId ? String(d.workItemId) : null,
          decision: d.decision === "reject" ? "reject" : "approve",
          sensitivity: d.sensitivity === "sensitive" ? "sensitive" : "routine",
          // A payload cannot vouch for an Aupulens session (F39 #7): sensitive always needs the web.
          requiresWebAuth: d.sensitivity === "sensitive",
          actorUserId: d.actorUserId ? String(d.actorUserId) : null,
        },
      },
    ];
  }
  if (obj.objectType === "message") {
    return [
      {
        type: "message.received",
        ...ctx,
        source: { provider: "slack_teams", objectType: "message", objectId: obj.objectId, eventId: obj.eventId },
        occurredAt: obj.occurredAt ?? "",
        amountMinor: null,
        currency: null,
        fields: {
          surface: d.surface === "teams" ? "teams" : "slack",
          channelId: d.channelId ? String(d.channelId) : null,
          partyId: d.partyId ? String(d.partyId) : null,
        },
      },
    ];
  }
  return [];
}

