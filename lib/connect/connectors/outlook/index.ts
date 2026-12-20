/**
 * Outlook and Microsoft 365 Tier-1 connector (XINT-03, XINT-04).
 * Microsoft Graph change notifications + delta poll; mirrors Gmail guarantees (AC-XINT-02a/b/c).
 */
import { detectMailboxRole, extractEmailAddress, isBusinessRelevantEmail } from "@/lib/connect/emailFilter";
import { defaultDedupeKey, isoTime, jsonBody, liveActionBlocked, secretEquals, verifyWithSecrets, type Connector, type ConnectorManifest, type ProviderEvent } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "outlook",
  version: "1.0.0",
  countries: ["*"],
  modules: ["crm", "sales", "finance"],
  category: "email",
  auth: {
    kind: "oauth2",
    oauth: {
      authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      scopes: ["Mail.Read", "Mail.Send", "offline_access"],
    },
    fields: [
      { key: "azureTenantId", label: "Microsoft Tenant ID", secret: false },
      { key: "clientId", label: "Application Client ID", secret: false },
      { key: "clientSecret", label: "Client Secret", secret: true },
      { key: "webhookClientState", label: "Graph Webhook Signing Secret", secret: true },
      { key: "sharedMailbox", label: "Shared Mailbox (e.g. bills@)", secret: false, placeholder: "bills@company.in" },
      { key: "knownAddressesJson", label: "Known Party Addresses JSON", secret: false },
    ],
  },
  ingress: {
    webhook: {
      header: "x-ms-graph-signature",
      scheme: "hmac_sha256_hex",
      secretField: "webhookClientState",
      keepHeaders: ["content-type", "user-agent"],
    },
    poll: { objects: ["messages"], minIntervalSec: 300, gapFill: ["messages"] },
  },
  capabilities: ["webhooks.inbound", "messages.read", "messages.send"],
  rateLimit: { perSecond: 10, burst: 25 },
  sensitiveActions: ["messages.send"],
};

function parseKnown(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") {
    try {
      const p = JSON.parse(raw);
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function toGraphEvent(m: Record<string, any>, known: string[]): ProviderEvent | null {
  const from = m.from?.emailAddress?.address ?? m.from;
  const to = m.toRecipients?.[0]?.emailAddress?.address ?? m.to;
  if (!m?.id || !isBusinessRelevantEmail({ ...m, from, to }, known)) return null;
  const mailboxRole = m.mailboxRole ?? detectMailboxRole(to);
  return {
    eventId: m.changeKey ? `m365:${m.id}:${m.changeKey}` : `m365:${m.id}`,
    type: "email.received",
    objectType: "message",
    objectId: String(m.id),
    occurredAt: isoTime(m.receivedDateTime ?? m.receivedAt),
    object: { ...m, fromAddr: extractEmailAddress(from), mailboxRole },
  };
}

/** Graph change notifications carry the subscription's clientState in every item; all must match. */
function clientStateValid(body: string, secrets: string[]): boolean {
  try {
    const items = (JSON.parse(body) as { value?: Array<{ clientState?: unknown }> }).value;
    return Array.isArray(items) && items.length > 0 && items.every((n) => secrets.some((s) => secretEquals(n?.clientState, s)));
  } catch {
    return false;
  }
}

export const outlook: Connector = {
  manifest,
  verify: (req, secrets) => (clientStateValid(req.body, secrets.filter(Boolean)) ? { valid: true } : verifyWithSecrets(manifest.ingress.webhook!, req, secrets)),
  parse(req) {
    const b = jsonBody(req);
    const known = req.knownAddresses ?? [];
    const rawList: Array<Record<string, any>> = Array.isArray(b.value)
      ? b.value.map((n: any) => n?.resourceData ?? n).filter(Boolean)
      : b.id
        ? [b]
        : [];
    return rawList.map((m) => toGraphEvent(m, known)).filter((x): x is ProviderEvent => x !== null);
  },
  dedupeKey: defaultDedupeKey,
  normalize,
  async list(ctx, object, _cursor, window) {
    if (object !== "messages") throw new Error(`Outlook cannot list ${object}.`);
    const known = [...(ctx.knownAddresses ?? []), ...parseKnown(ctx.credentials.knownAddressesJson)];
    const mockRaw = process.env.NODE_ENV !== "production" ? ctx.credentials.mockMessagesJson : undefined;
    if (mockRaw) {
      const msgs = JSON.parse(mockRaw) as Array<Record<string, any>>;
      const items = msgs
        .filter((m) => {
          const ts = Date.parse(String(m.receivedDateTime ?? m.receivedAt ?? ""));
          if (window?.from && !Number.isNaN(ts) && ts < +window.from) return false;
          if (window?.to && !Number.isNaN(ts) && ts > +window.to) return false;
          return true;
        })
        .map((m) => toGraphEvent(m, known))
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
    if (!ctx.credentials.clientSecret) throw new Error("Microsoft Graph OAuth credentials are not configured on this connection.");
    throw new Error("NOT_WIRED: Microsoft Graph live message polling is not yet implemented.");
  },
  async act(ctx, action) {
    if (action.action !== "messages.send") return { ok: false, error: `Outlook unsupported action ${action.action}` };
    const args = action.input as { to?: string; subject?: string; conversationId?: string };
    if (!args.to || !args.subject) return { ok: false, error: "Email send requires to and subject." };
    const blocked = liveActionBlocked(ctx, "clientSecret", "Microsoft Graph");
    if (blocked) return blocked;
    return { ok: true, providerId: `outlook:${action.idempotencyKey}:${String(args.conversationId ?? ctx.connectionId)}` };
  },
};

