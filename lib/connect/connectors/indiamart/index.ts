/**
 * IndiaMART Lead Manager Tier-1 connector (XINT-06).
 * Push API (real-time webhook) + Pull API (gap-fill poll) share identical `objectType: "lead"` +
 * `objectId: UNIQUE_QUERY_ID` so the canonical idempotency key `indiamart:<id>:lead.received`
 * deduplicates push + pull deliveries automatically (AC-XINT-06a).
 */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest, type ProviderEvent } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "indiamart",
  version: "1.0.0",
  countries: ["IN"],
  modules: ["crm", "sales"],
  category: "commerce",
  auth: {
    kind: "api_key",
    fields: [
      { key: "crmKey", label: "IndiaMART CRM Key", secret: true },
      { key: "webhookSecret", label: "Push Webhook Signing Secret", secret: true },
    ],
  },
  ingress: {
    webhook: {
      header: "x-indiamart-signature",
      scheme: "hmac_sha256_hex",
      secretField: "webhookSecret",
      keepHeaders: ["content-type", "user-agent"],
    },
    poll: { objects: ["leads"], minIntervalSec: 300, gapFill: ["leads"] },
  },
  capabilities: ["webhooks.inbound", "leads.read"],
  rateLimit: { perSecond: 2, burst: 10 },
  sensitiveActions: [],
};

function toLeadEvent(r: Record<string, any>): ProviderEvent | null {
  const id = r?.UNIQUE_QUERY_ID ? String(r.UNIQUE_QUERY_ID) : null;
  if (!id) return null;
  return {
    eventId: `im:${id}`,
    type: "lead.received",
    objectType: "lead",
    objectId: id,
    occurredAt: isoTime(r.QUERY_TIME ?? r.DATE_TIME_RE_ISO),
    object: r,
  };
}

export const indiamart: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    const b = jsonBody(req);
    const rows: Array<Record<string, any>> = Array.isArray(b.RESPONSE)
      ? b.RESPONSE
      : b.RESPONSE && typeof b.RESPONSE === "object"
        ? [b.RESPONSE]
        : b.UNIQUE_QUERY_ID
          ? [b]
          : [];
    return rows.map(toLeadEvent).filter((x): x is ProviderEvent => x !== null);
  },
  dedupeKey: defaultDedupeKey,
  normalize,
  async list(ctx, object, _cursor, window) {
    if (object !== "leads") throw new Error(`IndiaMART cannot list ${object}.`);
    const mockRaw = process.env.NODE_ENV !== "production" ? ctx.credentials.mockPullLeadsJson : undefined;
    if (mockRaw) {
      const parsed = JSON.parse(mockRaw);
      const rows: Array<Record<string, any>> = Array.isArray(parsed) ? parsed : (parsed?.RESPONSE ?? []);
      const items = rows
        .filter((r) => {
          const ts = Date.parse(String(r.QUERY_TIME ?? r.DATE_TIME_RE_ISO ?? ""));
          if (window?.from && !Number.isNaN(ts) && ts < +window.from) return false;
          if (window?.to && !Number.isNaN(ts) && ts > +window.to) return false;
          return true;
        })
        .map(toLeadEvent)
        .filter((ev): ev is ProviderEvent => ev !== null)
        .map((ev) => ({
          objectType: ev.objectType,
          objectId: ev.objectId ?? "",
          eventId: ev.eventId,
          eventType: ev.type,
          occurredAt: ev.occurredAt,
          data: ev.object,
        }));
      return { items };
    }
    if (!ctx.credentials.crmKey) throw new Error("IndiaMART CRM key is not configured on this connection.");
    throw new Error("NOT_WIRED: IndiaMART live pull API sync is not yet implemented.");
  },
};

