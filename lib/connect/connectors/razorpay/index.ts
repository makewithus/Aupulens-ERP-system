/** Razorpay (§64.10 wave 1, India first gateway). Ingress and normalize only; fetch/list/posting rules arrive with INT-03/INT-06. */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "razorpay",
  version: "1.0.0",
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
  ingress: { webhook: { header: "x-razorpay-signature", scheme: "hmac_sha256_hex", secretField: "webhookSecret", keepHeaders: ["content-type", "user-agent", "x-razorpay-event-id"] } },
  capabilities: ["payments.read", "webhooks.inbound"],
  rateLimit: { perSecond: 10, burst: 20 },
  sensitiveActions: [],
};

export const razorpay: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    // One event per delivery: { event, contains: ["payment", ...], payload: { payment: { entity } }, created_at }.
    const b = jsonBody(req);
    const objectType = String(b.contains?.[0] ?? "unknown");
    const entity = b.payload?.[objectType]?.entity ?? null;
    return [{ eventId: req.headers["x-razorpay-event-id"] || null, type: String(b.event ?? "unknown"), objectType, objectId: entity?.id ? String(entity.id) : null, occurredAt: isoTime(b.created_at), object: entity }];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
};
