/**
 * §64.4 Aupulens Connect SDK (INT-01). A connector implements `Connector`: it never touches models, the posting
 * engine or the UI; the Connect runtime calls it and it returns data. `normalize` lives in the connector's own
 * `normalize.ts`, which ESLint keeps pure (AC-INT-01b), and is tested with recorded fixtures (`harness.ts`,
 * AC-INT-01a). Server only (node:crypto); no models.
 */
import crypto from "node:crypto";
import type { CredentialField, SignatureScheme } from "@/lib/integrations/registry";
import { verifyWebhookSignature } from "@/lib/integrations/webhookVerify";
import type { CanonicalEvent } from "./canonical";

export type { CanonicalEvent } from "./canonical";
export const MODULE_KEYS = ["finance", "sales", "crm", "hr", "inventory", "procurement", "projects", "platform"] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];
export const CATEGORIES = ["payments", "bank", "tax", "commerce", "accounting", "payroll", "comms", "email", "storage", "identity", "logistics", "custom"] as const;
export const AUTH_KINDS = ["api_key", "oauth2", "hmac", "bridge", "file"] as const;

export type WebhookSpec = {
  /** Header carrying the signature. */
  header: string;
  scheme: SignatureScheme;
  /** Credential field holding the signing secret. */
  secretField: string;
  /** Headers kept on the raw event (lower case); never the signature or auth headers. */
  keepHeaders?: string[];
};
export type OAuthSpec = { authorizeUrl: string; tokenUrl: string; scopes: string[] };
export type FileSpec = { formats: string[] };

export interface ConnectorManifest {
  id: string;
  /** semver; stored on every raw event. */
  version: string;
  countries: ("IN" | "US" | "*")[];
  modules: ModuleKey[];
  category: (typeof CATEGORIES)[number];
  auth: { kind: (typeof AUTH_KINDS)[number]; fields?: CredentialField[]; oauth?: OAuthSpec };
  ingress: { webhook?: WebhookSpec; poll?: { objects: string[]; minIntervalSec: number; /** objects the 15-minute gap fill lists (INT-09); default all `objects`. */ gapFill?: string[] }; file?: FileSpec };
  /** 'payments.read', 'payouts.read', 'refunds.write', 'messages.send', ... */
  capabilities: string[];
  rateLimit: { perSecond: number; burst: number };
  /** Outbound actions that always need a person (P8). */
  sensitiveActions: string[];
}

/** One inbound delivery: headers lower-cased, the body as the exact bytes received. `knownAddresses` is set only by
 *  the server (ingress) from the tenant's address book, never read from the delivery (AC-XINT-02b). */
export type RawRequest = { headers: Record<string, string>; body: string; knownAddresses?: string[] };
export type VerifyResult = { valid: boolean; reason?: string };
/** One provider event split from a delivery. `object` is the provider object as the delivery carried it. */
export type ProviderEvent = { eventId: string | null; type: string; objectType: string; objectId: string | null; occurredAt: string | null; object: unknown };
/** The current state of a provider object (from the delivery today; from fetch-on-notify once INT-03 runs). */
export type ProviderObject = { objectType: string; objectId: string; eventId: string | null; eventType: string; occurredAt: string | null; data: unknown };
export type NormCtx = { tenantId: string; entityId: string; connectionId: string };
export type ConnCtx = NormCtx & { credentials: Record<string, string>; knownAddresses?: string[] };
export type ObjectRef = { objectType: string; objectId: string };
export type Page<T> = { items: T[]; next?: string };
export type OutboundAction = { action: string; idempotencyKey: string; input: Record<string, unknown> };
export type ActionResult = { ok: boolean; providerId?: string; error?: string };
export type HealthResult = { ok: boolean; checkedAt: string; detail?: string };

export interface Connector {
  manifest: ConnectorManifest;
  /** Accepts the current and the previous secret (rotation). */
  verify(req: RawRequest, secrets: string[]): VerifyResult;
  /** Splits a delivery into events; no I/O. Throws on a body it cannot read. */
  parse(req: RawRequest): ProviderEvent[];
  /** Provider event id, else a hash of type + object id + state. */
  dedupeKey(e: ProviderEvent): string;
  /** Pure: tested with recorded fixtures. */
  normalize(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[];
  // shortcut: fetch/list/act/health are optional until INT-03 (gap fill) and INT-05 (connections v2 health) build them;
  // validateConnector already requires list when the manifest declares polling and act when it declares outbound capabilities.
  fetch?(ctx: ConnCtx, ref: ObjectRef): Promise<ProviderObject>;
  /** `window` limits to objects created in [from, to) (INT-08 daily check, INT-09 gap fill); `cursor` pages inside it. */
  list?(ctx: ConnCtx, object: string, cursor?: string, window?: { from?: Date; to?: Date }): Promise<Page<ProviderObject>>;
  act?(ctx: ConnCtx, action: OutboundAction): Promise<ActionResult>;
  health?(ctx: ConnCtx): Promise<HealthResult>;
}

/** Signature check against each secret (current first); valid if any matches. */
export function verifyWithSecrets(spec: WebhookSpec, req: RawRequest, secrets: string[]): VerifyResult {
  const usable = secrets.filter(Boolean);
  if (!usable.length) return { valid: false, reason: "No signing secret configured" };
  let last: VerifyResult = { valid: false, reason: "Signature mismatch" };
  for (const s of usable) {
    last = verifyWebhookSignature(spec.scheme, req.body, req.headers[spec.header.toLowerCase()], s);
    if (last.valid) return last;
  }
  return last;
}

/** Constant-time equality of two shared-secret strings (push tokens, Graph clientState). */
export function secretEquals(given: unknown, secret: string): boolean {
  if (typeof given !== "string" || !given || !secret) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(a, b) && given.length === secret.length;
}

/**
 * Outbound send stubs never report success in production (F39 #7): no token → NOT_CONFIGURED; with a token the live
 * provider call is not built yet → NOT_WIRED. Outside production the caller's stub answer stands (tests, demos).
 */
export function liveActionBlocked(ctx: ConnCtx, tokenField: string, provider: string): ActionResult | null {
  if (process.env.NODE_ENV !== "production") return null;
  if (!ctx.credentials[tokenField]) return { ok: false, error: `NOT_CONFIGURED: ${provider} OAuth token is missing on this connection.` };
  return { ok: false, error: `NOT_WIRED: live ${provider} sending is not built yet; nothing was sent.` };
}

/** Default dedupe key: the provider event id, else a hash of type + object id + object state. */
export function defaultDedupeKey(e: ProviderEvent): string {
  if (e.eventId) return `evt:${e.eventId}`;
  return `h:${crypto.createHash("sha256").update(`${e.type}|${e.objectId ?? ""}|${JSON.stringify(e.object ?? null)}`).digest("hex")}`;
}

export function toProviderObject(e: ProviderEvent): ProviderObject | null {
  return e.objectId ? { objectType: e.objectType, objectId: e.objectId, eventId: e.eventId, eventType: e.type, occurredAt: e.occurredAt, data: e.object } : null;
}

/** Parses a JSON body; a body that is not a JSON object throws (the runtime stores it as a failed raw event). */
export function jsonBody(req: RawRequest): Record<string, any> {
  const v = JSON.parse(req.body);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Body is not a JSON object");
  return v;
}

/** Unix seconds (or an ISO string) to ISO; null when missing or unreadable. */
export function isoTime(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v * 1000).toISOString();
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const OUTBOUND = /\.(write|send)$/;

/** Manifest validation (INT-01): problems, empty when valid. */
export function manifestProblems(m: ConnectorManifest): string[] {
  const p: string[] = [];
  if (!/^[a-z][a-z0-9_]*$/.test(m?.id ?? "")) p.push("id must be lower-case letters, digits and _");
  if (!SEMVER.test(m?.version ?? "")) p.push("version must be semver");
  if (!m?.countries?.length || m.countries.some((c) => !["IN", "US", "*"].includes(c))) p.push("countries must list IN, US or *");
  if (!m?.modules?.length || m.modules.some((x) => !(MODULE_KEYS as readonly string[]).includes(x))) p.push(`modules must be from ${MODULE_KEYS.join(", ")}`);
  if (!(CATEGORIES as readonly string[]).includes(m?.category)) p.push("unknown category");
  if (!(AUTH_KINDS as readonly string[]).includes(m?.auth?.kind)) p.push("unknown auth kind");
  if (m?.auth?.kind === "oauth2" && !m.auth.oauth) p.push("oauth2 needs an oauth spec");
  const ingress = m?.ingress ?? {};
  if (!ingress.webhook && !ingress.poll && !ingress.file && !m?.capabilities?.some((c) => OUTBOUND.test(c))) p.push("a connector needs an ingress (webhook, poll or file) or an outbound capability");
  if (ingress.webhook) {
    const w = ingress.webhook;
    if (!w.header || !w.scheme || !w.secretField) p.push("webhook needs header, scheme and secretField");
    else if (!m.auth.fields?.some((f) => f.key === w.secretField && f.secret)) p.push(`webhook secretField ${w.secretField} must be a secret credential field`);
    const banned = (w.keepHeaders ?? []).filter((h) => h !== h.toLowerCase() || h === w.header.toLowerCase() || /authorization|cookie|signature|hmac/.test(h));
    if (banned.length) p.push(`keepHeaders must be lower case and never carry signatures or auth: ${banned.join(", ")}`);
  }
  if (ingress.poll && (!ingress.poll.objects?.length || !(ingress.poll.minIntervalSec >= 60))) p.push("poll needs objects and minIntervalSec of at least 60");
  if (!m?.capabilities?.length) p.push("capabilities must not be empty");
  if (!(m?.rateLimit?.perSecond > 0) || !(m?.rateLimit?.burst >= m?.rateLimit?.perSecond)) p.push("rateLimit needs perSecond > 0 and burst >= perSecond");
  if (!Array.isArray(m?.sensitiveActions)) p.push("sensitiveActions must be a list");
  return p;
}

/** Manifest problems plus what the declared ingress and capabilities require of the implementation. */
export function connectorProblems(c: Connector): string[] {
  const p = manifestProblems(c.manifest);
  if (c.manifest.ingress?.poll && !c.list) p.push("poll ingress needs list()");
  if (c.manifest.capabilities?.some((x) => OUTBOUND.test(x)) && !c.act) p.push("outbound capabilities need act()");
  if (typeof c.normalize !== "function") p.push("normalize missing");
  return p.map((x) => `${c.manifest?.id ?? "?"}: ${x}`);
}

/** INT-07 (§64.7 key 1): the notes key every outbound payment request carries (Razorpay `notes`, Stripe `metadata`). */
export const INVOICE_REF_KEY = "invoice_id";
export class OutboundRefError extends Error {}
const OBJECT_ID = /^[a-f0-9]{24}$/i;

/** Notes for an outbound payment request: the caller's extras plus the Aupulens invoice id, which no extra overrides. */
export function invoiceRefNotes(invoiceId: unknown, extra: Record<string, string> = {}): Record<string, string> {
  const id = String(invoiceId ?? "");
  if (!OBJECT_ID.test(id)) throw new OutboundRefError("An outbound payment request needs the Aupulens invoice id.");
  return { ...extra, [INVOICE_REF_KEY]: id };
}

/** Refuses an outbound payment request whose notes do not name an invoice. */
export function assertInvoiceRef(notes: Record<string, unknown> | undefined): void {
  if (!OBJECT_ID.test(String(notes?.[INVOICE_REF_KEY] ?? ""))) throw new OutboundRefError(`Outbound payment request without notes.${INVOICE_REF_KEY}.`);
}
