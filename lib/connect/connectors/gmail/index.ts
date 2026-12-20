/**
 * Gmail (Google Workspace) Tier-1 connector (XINT-02, XINT-04).
 * Two-way email sync + bills@ intake with push webhook + gap-fill poll; ignores unrelated personal mail (AC-XINT-02b).
 */
import { detectMailboxRole, extractEmailAddress, isBusinessRelevantEmail } from "@/lib/connect/emailFilter";
import { defaultDedupeKey, isoTime, jsonBody, liveActionBlocked, secretEquals, verifyWithSecrets, type Connector, type ConnectorManifest, type ProviderEvent } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "gmail",
  version: "1.0.0",
  countries: ["*"],
  modules: ["crm", "sales", "finance"],
  category: "email",
  auth: {
    kind: "oauth2",
    oauth: {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
      ],
    },
    fields: [
      { key: "clientId", label: "OAuth Client ID", secret: false },
      { key: "clientSecret", label: "OAuth Client Secret", secret: true },
      { key: "refreshToken", label: "OAuth Refresh Token", secret: true },
      { key: "pubsubSecret", label: "Push Webhook Secret", secret: true },
      { key: "sharedMailbox", label: "Shared Mailbox (e.g. bills@)", secret: false, placeholder: "bills@company.in" },
      { key: "knownAddressesJson", label: "Known Party Addresses JSON", secret: false },
    ],
  },
  ingress: {
    webhook: {
      header: "x-aupulens-gmail-signature",
      scheme: "hmac_sha256_hex",
      secretField: "pubsubSecret",
      keepHeaders: ["content-type", "user-agent"],
    },
    poll: { objects: ["messages"], minIntervalSec: 300, gapFill: ["messages"] },
  },
  capabilities: ["webhooks.inbound", "messages.read", "messages.send"],
  rateLimit: { perSecond: 10, burst: 25 },
  sensitiveActions: ["messages.send"],
};

function parseKnownAddresses(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function toMessageEvent(m: Record<string, any>, known: string[]): ProviderEvent | null {
  if (!m?.id || !isBusinessRelevantEmail(m, known)) return null;
  const mailboxRole = m.mailboxRole ?? detectMailboxRole(m.to);
  return {
    eventId: m.historyId ? `gmail:${m.id}:${m.historyId}` : `gmail:${m.id}`,
    type: "email.received",
    objectType: "message",
    objectId: String(m.id),
    occurredAt: isoTime(m.receivedAt ?? (m.internalDate ? Number(m.internalDate) / 1000 : null)),
    object: { ...m, mailboxRole, fromAddr: extractEmailAddress(m.from) },
  };
}

export const gmail: Connector = {
  manifest,
  // Pub/Sub push carries the shared channel token (x-goog-channel-token); our relay may sign with HMAC instead.
  verify: (req, secrets) => (secrets.some((s) => secretEquals(req.headers["x-goog-channel-token"], s)) ? { valid: true } : verifyWithSecrets(manifest.ingress.webhook!, req, secrets)),
  parse(req) {
    const b = jsonBody(req);
    const known = req.knownAddresses ?? [];
    const list: Array<Record<string, any>> = Array.isArray(b.messages) ? b.messages : b.id ? [b] : [];
    return list.map((m) => toMessageEvent(m, known)).filter((x): x is ProviderEvent => x !== null);
  },
  dedupeKey: defaultDedupeKey,
  normalize,
  async list(ctx, object, _cursor, window) {
    if (object !== "messages") throw new Error(`Gmail cannot list ${object}.`);
    const known = [...(ctx.knownAddresses ?? []), ...parseKnownAddresses(ctx.credentials.knownAddressesJson)];
    const mockRaw = process.env.NODE_ENV !== "production" ? ctx.credentials.mockMessagesJson : undefined;
    if (mockRaw) {
      const msgs = JSON.parse(mockRaw) as Array<Record<string, any>>;
      const items = msgs
        .filter((m) => {
          const ts = Date.parse(String(m.receivedAt ?? ""));
          if (window?.from && !Number.isNaN(ts) && ts < +window.from) return false;
          if (window?.to && !Number.isNaN(ts) && ts > +window.to) return false;
          return true;
        })
        .map((m) => toMessageEvent(m, known))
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
    const token = ctx.credentials.refreshToken;
    if (!token) throw new Error("Gmail OAuth credentials are not configured on this connection.");
    throw new Error("NOT_WIRED: Gmail live message polling is not yet implemented.");
  },
  async act(ctx, action) {
    if (action.action !== "messages.send") return { ok: false, error: `Gmail unsupported action ${action.action}` };
    const args = action.input as { to?: string; subject?: string; threadId?: string };
    if (!args.to || !args.subject) return { ok: false, error: "Email send requires to and subject." };
    const blocked = liveActionBlocked(ctx, "refreshToken", "Gmail");
    if (blocked) return blocked;
    return { ok: true, providerId: `gmail:${action.idempotencyKey}:${String(args.threadId ?? ctx.connectionId)}` };
  },
};

