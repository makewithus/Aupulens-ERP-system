/** WhatsApp Business (comms, non-posting). One delivery can carry many messages and statuses; each is an event. */
import { defaultDedupeKey, isoTime, jsonBody, verifyWithSecrets, type Connector, type ConnectorManifest, type ProviderEvent } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "whatsapp",
  version: "1.0.0",
  countries: ["*"],
  modules: ["crm", "sales"],
  category: "comms",
  auth: {
    kind: "api_key",
    fields: [
      { key: "accessToken", label: "Access Token", secret: true },
      { key: "phoneNumberId", label: "Phone Number ID", secret: false },
      { key: "appSecret", label: "App Secret", secret: true },
    ],
  },
  ingress: { webhook: { header: "x-hub-signature-256", scheme: "github_sha256", secretField: "appSecret", keepHeaders: ["content-type", "user-agent"] } },
  capabilities: ["messages.read", "webhooks.inbound"],
  rateLimit: { perSecond: 20, burst: 40 },
  sensitiveActions: ["messages.send"],
};

export const whatsapp: Connector = {
  manifest,
  verify: (req, secrets) => verifyWithSecrets(manifest.ingress.webhook!, req, secrets),
  parse(req) {
    const out: ProviderEvent[] = [];
    for (const entry of jsonBody(req).entry ?? []) for (const change of entry?.changes ?? []) {
      for (const m of change?.value?.messages ?? []) out.push({ eventId: m?.id ? `msg:${m.id}` : null, type: "message", objectType: "message", objectId: m?.id ? String(m.id) : null, occurredAt: isoTime(Number(m?.timestamp)), object: m });
      for (const s of change?.value?.statuses ?? []) out.push({ eventId: s?.id ? `status:${s.id}:${s.status}` : null, type: `status.${s?.status}`, objectType: "status", objectId: s?.id ? String(s.id) : null, occurredAt: isoTime(Number(s?.timestamp)), object: s });
    }
    return out;
  },
  dedupeKey: defaultDedupeKey,
  normalize,
};
