/** Generic signed webhook (custom). Raw storage, dedupe and retries only: no canonical meaning until a mapping exists. */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "generic_webhook",
  version: "1.0.0",
  countries: ["*"],
  modules: ["platform"],
  category: "custom",
  auth: { kind: "hmac", fields: [{ key: "signingSecret", label: "Signing Secret", secret: true }] },
  ingress: { webhook: { header: "x-aupulens-signature", scheme: "hmac_sha256_hex", secretField: "signingSecret", keepHeaders: ["content-type", "user-agent", "x-aupulens-event-id"] } },
  capabilities: ["webhooks.inbound"],
  rateLimit: { perSecond: 10, burst: 20 },
  sensitiveActions: [],
};

export const genericWebhook: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    const b = jsonBody(req);
    const id = b.id ?? b.data?.id;
    return [{ eventId: req.headers["x-aupulens-event-id"] || null, type: String(b.type ?? b.event ?? "webhook"), objectType: String(b.object ?? "custom"), objectId: id != null ? String(id) : null, occurredAt: isoTime(b.created_at ?? b.created), object: b }];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
};
