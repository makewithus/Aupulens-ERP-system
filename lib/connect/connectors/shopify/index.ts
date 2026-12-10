/** Shopify (commerce). One order per delivery; the topic header names the event. */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "shopify",
  version: "1.0.0",
  countries: ["*"],
  modules: ["sales", "inventory"],
  category: "commerce",
  auth: {
    kind: "api_key",
    fields: [
      { key: "shopDomain", label: "Shop Domain", secret: false, placeholder: "mystore.myshopify.com" },
      { key: "adminApiToken", label: "Admin API Access Token", secret: true },
      { key: "webhookSecret", label: "Webhook Signing Secret", secret: true },
    ],
  },
  ingress: { webhook: { header: "x-shopify-hmac-sha256", scheme: "hmac_sha256_base64", secretField: "webhookSecret", keepHeaders: ["content-type", "user-agent", "x-shopify-topic", "x-shopify-webhook-id", "x-shopify-shop-domain"] } },
  capabilities: ["orders.read", "products.read", "webhooks.inbound"],
  rateLimit: { perSecond: 2, burst: 40 },
  sensitiveActions: [],
};

export const shopify: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    const b = jsonBody(req);
    const topic = req.headers["x-shopify-topic"] || "unknown";
    const objectType = topic.split("/")[0].replace(/s$/, "");
    // Shopify ids exceed 2^53, so JSON.parse rounds `id`; the exact id is the tail of admin_graphql_api_id.
    const gid = typeof b.admin_graphql_api_id === "string" ? b.admin_graphql_api_id.split("/").pop() : null;
    const objectId = gid || (Number.isSafeInteger(b.id) ? String(b.id) : null);
    return [{ eventId: req.headers["x-shopify-webhook-id"] || null, type: topic, objectType, objectId, occurredAt: isoTime(b.updated_at ?? b.created_at), object: b }];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
};
