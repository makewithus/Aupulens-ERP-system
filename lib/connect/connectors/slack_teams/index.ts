/**
 * Slack and Microsoft Teams OAuth App Tier-1 connector (XINT-01).
 * Handles interactive Work Queue approvals + deal/case channel alerts.
 * Enforces AC-XINT-01b: sensitive approvals never execute from chat; they are decided in /inbox (see chatApprovals.ts).
 */
import crypto from "node:crypto";
import { defaultDedupeKey, isoTime, jsonBody, liveActionBlocked, secretEquals, verifyWithSecrets, type Connector, type ConnectorManifest, type ProviderEvent, type RawRequest, type VerifyResult } from "@/lib/connect/sdk";
import { normalize } from "./normalize";

const manifest: ConnectorManifest = {
  id: "slack_teams",
  version: "1.0.0",
  countries: ["*"],
  modules: ["platform", "crm", "finance"],
  category: "comms",
  auth: {
    kind: "oauth2",
    oauth: {
      authorizeUrl: "https://slack.com/oauth/v2/authorize",
      tokenUrl: "https://slack.com/api/oauth.v2.access",
      scopes: ["chat:write", "commands", "im:write"],
    },
    fields: [
      { key: "botToken", label: "App Bot Token", secret: true },
      { key: "signingSecret", label: "Request Signing Secret", secret: true },
      { key: "providerFlavor", label: "App Flavor (slack | teams)", secret: false, placeholder: "slack" },
      { key: "channelId", label: "Default Alerts Channel ID", secret: false },
    ],
  },
  ingress: {
    webhook: {
      header: "x-slack-signature",
      scheme: "hmac_sha256_hex",
      secretField: "signingSecret",
      keepHeaders: ["content-type", "user-agent"],
    },
  },
  capabilities: ["webhooks.inbound", "messages.read", "messages.send", "approvals.write"],
  rateLimit: { perSecond: 10, burst: 20 },
  sensitiveActions: ["approvals.write", "messages.send"],
};

const SLACK_TOLERANCE_SEC = 300;

/** Slack signing v0: `v0=` + HMAC-SHA256 of `v0:<x-slack-request-timestamp>:<body>`, within 5 minutes. */
export function verifySlackV0(req: RawRequest, secrets: string[], nowSec = Date.now() / 1000): VerifyResult {
  const ts = req.headers["x-slack-request-timestamp"];
  if (!ts || !/^\d+$/.test(ts)) return { valid: false, reason: "Missing Slack request timestamp" };
  if (Math.abs(nowSec - Number(ts)) > SLACK_TOLERANCE_SEC) return { valid: false, reason: "Timestamp outside tolerance" };
  const given = req.headers["x-slack-signature"];
  const ok = secrets.filter(Boolean).some((s) => secretEquals(given, `v0=${crypto.createHmac("sha256", s).update(`v0:${ts}:${req.body}`).digest("hex")}`));
  return ok ? { valid: true } : { valid: false, reason: "Signature mismatch" };
}

export const slackTeams: Connector = {
  manifest,
  // Slack sends `v0=…` with a timestamp; the Teams relay signs the raw body with plain hex HMAC.
  verify: (req, secrets) => (req.headers["x-slack-signature"]?.startsWith("v0=") ? verifySlackV0(req, secrets) : verifyWithSecrets(manifest.ingress.webhook!, req, secrets)),
  parse(req): ProviderEvent[] {
    const b = jsonBody(req);
    const ts = isoTime(b.action_ts ?? b.timestamp ?? b.occurredAt);
    if (b.workItemId || b.type === "approval_action") {
      const id = String(b.actionId ?? `${b.workItemId ?? "wi"}:${b.decision ?? "approve"}`);
      return [{ eventId: `act:${id}`, type: "approval_action", objectType: "approval_action", objectId: id, occurredAt: ts, object: b }];
    }
    if (b.event?.type === "message" || b.type === "message") {
      const m = b.event ?? b;
      const id = String(m.client_msg_id ?? m.ts ?? m.id ?? "");
      return id
        ? [{ eventId: `stmsg:${id}`, type: "message", objectType: "message", objectId: id, occurredAt: ts, object: m }]
        : [];
    }
    return [];
  },
  dedupeKey: defaultDedupeKey,
  normalize,
  async act(ctx, action) {
    const args = action.input as {
      sensitivity?: string;
      workItemId?: string;
      decision?: string;
      surface?: string;
      channelId?: string;
    };
    if (action.action === "approvals.write") {
      // The caller cannot vouch for an Aupulens session; sensitive items are decided in /inbox (F39 #7).
      if (args.sensitivity === "sensitive") {
        return {
          ok: false,
          error: `WEB_AUTH_REQUIRED: Sensitive approval requires Aupulens sign-in (/inbox?verifyApproval=${encodeURIComponent(String(args.workItemId ?? ""))}).`,
        };
      }
      const blocked = liveActionBlocked(ctx, "botToken", "Slack/Teams");
      if (blocked) return blocked;
      const surface = args.surface === "teams" ? "teams" : "slack";
      return {
        ok: true,
        providerId: `${surface}:inbox.decide:${String(args.workItemId ?? action.idempotencyKey)}:${String(args.decision ?? "approve")}`,
      };
    }
    if (action.action === "messages.send") {
      const blocked = liveActionBlocked(ctx, "botToken", "Slack/Teams");
      if (blocked) return blocked;
      return {
        ok: true,
        providerId: `slack:${String(args.channelId ?? ctx.credentials.channelId ?? action.idempotencyKey)}`,
      };
    }
    return { ok: false, error: `slack_teams unsupported action ${action.action}` };
  },
};

