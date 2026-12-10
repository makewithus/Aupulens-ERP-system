/**
 * Razorpay (§64.10 wave 1, India first gateway; INT-06): webhooks for payments, payment links, refunds, disputes
 * and settlements; fetch() for fetch-on-notify; list() for backfill and the settlement recon rows that carry
 * fees and GST on fees (`GET /v1/settlements/recon/combined`); health() is a real authenticated probe.
 * act() creates payment links that always carry notes.invoice_id and reference_id (INT-07, key 1).
 * Posting rules live in lib/connect/postingRules.ts, never here.
 */
import { assertInvoiceRef, defaultDedupeKey, invoiceRefNotes, isoTime, jsonBody, verifyWithSecrets, type ConnCtx, type Connector, type ConnectorManifest, type ProviderObject } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const API = "https://api.razorpay.com/v1";
const PAGE = 100;

const manifest: ConnectorManifest = {
  id: "razorpay",
  version: "1.1.0",
  countries: ["IN"],
  modules: ["finance"],
  category: "payments",
  auth: {
    kind: "api_key",
    fields: [
      { key: "keyId", label: "Key ID", secret: false, placeholder: "rzp_live_..." },
      { key: "keySecret", label: "Key Secret", secret: true },
      { key: "webhookSecret", label: "Webhook Secret", secret: true },
    ],
  },
  ingress: {
    webhook: { header: "x-razorpay-signature", scheme: "hmac_sha256_hex", secretField: "webhookSecret", keepHeaders: ["content-type", "user-agent", "x-razorpay-event-id"] },
    poll: { objects: ["payments", "refunds", "disputes", "settlements", "settlement_recon"], minIntervalSec: 900, gapFill: ["payments", "refunds", "disputes", "settlements"] },
  },
  capabilities: ["payments.read", "refunds.read", "disputes.read", "payouts.read", "webhooks.inbound", "payment_links.write"],
  rateLimit: { perSecond: 10, burst: 20 },
  sensitiveActions: [],
};

/** The entity a delivery is about: a dispute or refund delivery also carries its payment, a link payment its link. */
const ENTITY_ORDER = ["dispute", "refund", "settlement", "payment"];

/** Razorpay collection paths for list()/fetch(); `settlement_recon` is listed per day (cursor YYYY-MM-DD). */
const PATHS: Record<string, { path: string; objectType: string }> = {
  payments: { path: "payments", objectType: "payment" },
  refunds: { path: "refunds", objectType: "refund" },
  disputes: { path: "disputes", objectType: "dispute" },
  settlements: { path: "settlements", objectType: "settlement" },
  payment_links: { path: "payment_links", objectType: "payment_link" },
};

export async function razorpayGet(ctx: ConnCtx, path: string, post?: unknown): Promise<any> {
  const { keyId, keySecret } = ctx.credentials;
  if (!keyId || !keySecret) throw new Error("Razorpay key id and secret are not set on this connection.");
  const headers: Record<string, string> = { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}` };
  const res = await fetch(`${API}/${path}`, post === undefined ? { headers } : { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(post) });
  if (!res.ok) throw new Error(`Razorpay ${post === undefined ? "GET" : "POST"} /${path.split("?")[0]} failed: ${res.status}`);
  return res.json();
}

const toObject = (objectType: string, data: any, objectId = String(data?.id ?? "")): ProviderObject => ({
  objectType, objectId, eventId: null, eventType: `${objectType}.fetched`, occurredAt: isoTime(data?.created_at), data,
});

export const razorpay: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    // One event per delivery: { event, contains: [...], payload: { <entity>: { entity } }, created_at }.
    const b = jsonBody(req);
    const contains: string[] = Array.isArray(b.contains) ? b.contains.map(String) : [];
    const objectType = ENTITY_ORDER.find((t) => contains.includes(t) && b.payload?.[t]?.entity) ?? String(contains[0] ?? "unknown");
    let entity = b.payload?.[objectType]?.entity ?? null;
    const link = b.payload?.payment_link?.entity;
    if (entity && objectType === "payment" && link) entity = { ...entity, _link: { id: link.id ?? null, reference_id: link.reference_id ?? null, notes: link.notes ?? {} } };
    return [{ eventId: req.headers["x-razorpay-event-id"] || null, type: String(b.event ?? "unknown"), objectType, objectId: entity?.id ? String(entity.id) : null, occurredAt: isoTime(b.created_at), object: entity }];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
  async fetch(ctx, ref) {
    const p = Object.values(PATHS).find((x) => x.objectType === ref.objectType);
    if (!p) throw new Error(`Razorpay cannot fetch ${ref.objectType}.`);
    return toObject(p.objectType, await razorpayGet(ctx, `${p.path}/${encodeURIComponent(ref.objectId)}`));
  },
  async list(ctx, object, cursor, window) {
    if (object === "settlement_recon") {
      // cursor = the IST day to read (YYYY-MM-DD); one call per day, paged inside.
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cursor ?? "");
      if (!m) throw new Error("settlement_recon needs a YYYY-MM-DD cursor.");
      const items: ProviderObject[] = [];
      for (let skip = 0; ; skip += PAGE) {
        const page = await razorpayGet(ctx, `settlements/recon/combined?year=${m[1]}&month=${Number(m[2])}&day=${Number(m[3])}&count=${PAGE}&skip=${skip}`);
        const rows: any[] = page?.items ?? [];
        items.push(...rows.map((r) => toObject("recon_row", r, `${r.settlement_id ?? "unsettled"}:${r.type}:${r.entity_id}`)));
        if (rows.length < PAGE) return { items };
      }
    }
    const p = PATHS[object];
    if (!p) throw new Error(`Razorpay cannot list ${object}.`);
    const skip = Number(cursor ?? 0) || 0;
    const sec = (d?: Date) => (d ? Math.floor(d.getTime() / 1000) : null);
    const range = `${window?.from ? `&from=${sec(window.from)}` : ""}${window?.to ? `&to=${sec(window.to) - 1}` : ""}`; // Razorpay `to` is inclusive
    const page = await razorpayGet(ctx, `${p.path}?count=${PAGE}&skip=${skip}${range}`);
    const rows: any[] = page?.items ?? [];
    return { items: rows.map((r) => toObject(p.objectType, r)), ...(rows.length === PAGE ? { next: String(skip + PAGE) } : {}) };
  },
  async act(ctx, action) {
    if (action.action !== "payment_links.create") return { ok: false, error: `Unknown action ${action.action}.` };
    const i = action.input as { invoiceId?: string; invoiceNumber?: string; amountMinor?: number; currency?: string };
    if (!Number.isSafeInteger(i.amountMinor) || i.amountMinor! <= 0) return { ok: false, error: "amountMinor must be a positive integer." };
    const notes = invoiceRefNotes(i.invoiceId, i.invoiceNumber ? { invoice_number: i.invoiceNumber } : {});
    assertInvoiceRef(notes);
    const body = { amount: i.amountMinor, currency: i.currency ?? "INR", reference_id: action.idempotencyKey.slice(0, 40), description: `Invoice ${i.invoiceNumber ?? i.invoiceId}`, notes };
    try {
      const link = await razorpayGet(ctx, "payment_links", body);
      return { ok: true, providerId: String(link.id) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },
  async health(ctx) {
    const checkedAt = new Date().toISOString();
    try {
      await razorpayGet(ctx, "payments?count=1");
      return { ok: true, checkedAt };
    } catch (e) {
      return { ok: false, checkedAt, detail: (e as Error).message };
    }
  },
};
