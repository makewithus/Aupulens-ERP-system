/** Stripe (§64.10, US pack, DEC-CP-001). Ingress and normalize only; fetch/list/posting rules arrive with INT-15. */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "stripe",
  version: "1.0.0",
  countries: ["US", "IN"],
  modules: ["finance"],
  category: "payments",
  auth: {
    kind: "api_key",
    fields: [
      { key: "secretKey", label: "Secret Key", secret: true, placeholder: "sk_live_..." },
      { key: "webhookSecret", label: "Webhook Signing Secret", secret: true, placeholder: "whsec_..." },
    ],
  },
  ingress: { webhook: { header: "stripe-signature", scheme: "stripe", secretField: "webhookSecret", keepHeaders: ["content-type", "user-agent"] } },
  capabilities: ["payments.read", "webhooks.inbound"],
  rateLimit: { perSecond: 25, burst: 50 },
  sensitiveActions: [],
};

export const stripe: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    // One event per delivery: { id: "evt_...", type, created, data: { object } }.
    const b = jsonBody(req);
    const o = b.data?.object ?? null;
    return [{ eventId: b.id ? String(b.id) : null, type: String(b.type ?? "unknown"), objectType: String(o?.object ?? "unknown"), objectId: o?.id ? String(o.id) : null, occurredAt: isoTime(b.created), object: o }];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
};
