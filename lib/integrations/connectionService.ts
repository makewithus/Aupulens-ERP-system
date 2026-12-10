/**
 * Connection service — the server-side lifecycle for Aupulens Connect (connections v2, INT-05).
 *
 * Secret credential fields go to the secret vault (`lib/connect/secretVault.ts`); the connection keeps only
 * their names in `credentialRef` (AC-INT-05a). Non-secret fields sit in `config`. Mode and account settings
 * change through `applyConnectionChanges` + `save()` so the live-mode rule runs (AC-INT-05b). Also the
 * "Test connection" probe and IntegrationEvent rows for the health dashboard. All functions are tenant-aware:
 * callers pass the connection loaded with the session's tenantId; nothing here trusts a client tenant.
 */

import crypto from "node:crypto";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { CONNECTION_MODES, CONNECTION_STATUS, LIVE_REQUIRED_ACCOUNTS, type ConnectionMode, type IConnection } from "@/models/shared/Connection";
import IntegrationEvent, {
  INTEGRATION_EVENT_DIRECTION,
  INTEGRATION_EVENT_STATUS,
} from "@/models/shared/IntegrationEvent";
import { getConnector } from "@/lib/integrations/registry";
import { secretName, secretVault } from "@/lib/connect/secretVault";

export class ConnectionChangeError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
  }
}

/** Stores supplied credential fields: secrets in the vault (name in credentialRef), others in config. Blank keeps the stored value. */
export async function storeCredentials(conn: IConnection, input: Record<string, unknown>): Promise<void> {
  const connector = getConnector(conn.connectorId);
  if (!connector) throw new ConnectionChangeError("UNKNOWN_CONNECTOR", 400, "Unknown connector.");
  const vault = secretVault();
  const refs = { ...(conn.credentialRef ?? {}) };
  const config = { ...(conn.config ?? {}) };
  for (const field of connector.credentials) {
    const val = input[field.key];
    if (typeof val !== "string" || val === "") continue;
    if (field.secret) {
      const name = secretName(String(conn._id), field.key);
      await vault.set(conn.tenantId, name, val);
      refs[field.key] = name;
    } else {
      config[field.key] = val;
    }
  }
  conn.credentialRef = refs;
  conn.config = config;
  conn.markModified("credentialRef");
  conn.markModified("config");
}

/** Usable credential values (server-only): vault secrets plus config. */
export async function resolveCredentials(conn: IConnection): Promise<Record<string, string>> {
  const vault = secretVault();
  const out: Record<string, string> = { ...(conn.config ?? {}) };
  for (const [key, name] of Object.entries(conn.credentialRef ?? {})) {
    const v = await vault.get(conn.tenantId, name);
    if (v !== null) out[key] = v;
  }
  return out;
}

/** The decrypted signing secret for inbound webhook verification; null when not set. */
export async function resolveWebhookSecret(conn: IConnection): Promise<string | null> {
  const connector = getConnector(conn.connectorId);
  const name = connector?.webhook ? conn.credentialRef?.[connector.webhook.secretField] : undefined;
  return name ? secretVault().get(conn.tenantId, name) : null;
}

/** Deletes the connection's vault secrets (before the connection itself is deleted). */
export async function removeCredentials(conn: IConnection): Promise<void> {
  const vault = secretVault();
  for (const name of Object.values(conn.credentialRef ?? {})) await vault.remove(conn.tenantId, name);
}

const SETTING_KEYS = ["clearingAccountId", "feeAccountId", "inTransitAccountId", "disputeAccountId", "bankAccountId"] as const;

/**
 * Applies a PATCH body's name, settings, cutoverAt and mode (changing accounts, mode or cutover is a person's
 * action, §64.9). Accounts must be this tenant's; live needs the clearing, fee and bank accounts.
 */
export async function applyConnectionChanges(conn: IConnection, body: Record<string, unknown>): Promise<void> {
  if (typeof body.name === "string" && body.name.trim()) conn.name = body.name.trim().slice(0, 120);
  if (body.settings !== undefined) {
    if (!body.settings || typeof body.settings !== "object") throw new ConnectionChangeError("INVALID_SETTINGS", 400, "settings must be an object.");
    const s = body.settings as Record<string, unknown>;
    for (const key of SETTING_KEYS) {
      if (s[key] === undefined) continue;
      if (s[key] === null || s[key] === "") {
        conn.set(`settings.${key}`, null);
        continue;
      }
      if (typeof s[key] !== "string" || !mongoose.isValidObjectId(s[key])) throw new ConnectionChangeError("INVALID_SETTINGS", 400, `settings.${key} must be an account id.`);
      if (!(await Account.exists({ _id: s[key], tenantId: conn.tenantId }))) throw new ConnectionChangeError("ACCOUNT_NOT_FOUND", 422, `settings.${key} is not an account of this workspace.`);
      conn.set(`settings.${key}`, new mongoose.Types.ObjectId(s[key] as string));
    }
    if (s.defaultTaxCodes !== undefined) {
      const t = s.defaultTaxCodes;
      if (!t || typeof t !== "object" || Object.values(t).some((v) => typeof v !== "string")) throw new ConnectionChangeError("INVALID_SETTINGS", 400, "settings.defaultTaxCodes maps keys to tax codes.");
      conn.set("settings.defaultTaxCodes", t);
    }
  }
  if (body.cutoverAt !== undefined) {
    const d = body.cutoverAt === null ? null : new Date(String(body.cutoverAt));
    if (d && Number.isNaN(d.getTime())) throw new ConnectionChangeError("INVALID_CUTOVER", 400, "cutoverAt must be a date.");
    conn.cutoverAt = d;
  }
  if (body.mode !== undefined) {
    if (!(CONNECTION_MODES as readonly string[]).includes(body.mode as string)) throw new ConnectionChangeError("INVALID_MODE", 400, `mode must be one of ${CONNECTION_MODES.join(", ")}.`);
    setMode(conn, body.mode as ConnectionMode);
  }
  const live = conn.mode === "live" || (conn.mode === "paused" && conn.resumeMode === "live");
  const gaps = live ? LIVE_REQUIRED_ACCOUNTS.filter((k) => !conn.settings?.[k]) : [];
  if (gaps.length) throw new ConnectionChangeError("LIVE_NEEDS_ACCOUNTS", 422, `Live needs ${gaps.join(", ")} set first (AC-INT-05b).`);
}

/** Paused remembers the mode to resume to (the kill switch keeps receiving, never posts). */
export function setMode(conn: IConnection, mode: ConnectionMode): void {
  if (mode === "paused") {
    if (conn.mode !== "paused") conn.resumeMode = conn.mode as IConnection["resumeMode"];
  } else {
    conn.resumeMode = mode;
  }
  conn.mode = mode;
}

/**
 * Client-safe view of a connection: which credential fields are set (booleans), never the values. The inbound
 * webhook URL is included so the user can paste it into the provider's dashboard.
 */
export function toClientView(conn: IConnection, baseUrl: string) {
  const connector = getConnector(conn.connectorId);
  const credentialsSet: Record<string, boolean> = {};
  for (const f of connector?.credentials ?? []) credentialsSet[f.key] = f.secret ? !!conn.credentialRef?.[f.key] : !!conn.config?.[f.key];
  return {
    _id: conn._id,
    connectorId: conn.connectorId,
    connectorName: connector?.name ?? conn.connectorId,
    name: conn.name,
    status: conn.status,
    mode: conn.mode,
    enabled: conn.mode !== "paused",
    cutoverAt: conn.cutoverAt,
    settings: conn.settings,
    config: conn.config,
    credentialsSet,
    hasWebhook: !!connector?.webhook,
    webhookUrl: connector?.webhook ? `${baseUrl}/api/public/connect/webhooks/${conn._id}/${conn.webhookToken}` : null,
    lastTestAt: conn.lastTestAt,
    lastEventAt: conn.lastEventAt,
    lastError: conn.lastError,
    createdAt: conn.createdAt,
  };
}

export function newWebhookToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

export async function logEvent(params: {
  tenantId: string;
  integrationId: unknown;
  connectorId: string;
  direction: (typeof INTEGRATION_EVENT_DIRECTION)[keyof typeof INTEGRATION_EVENT_DIRECTION];
  eventType: string;
  status: (typeof INTEGRATION_EVENT_STATUS)[keyof typeof INTEGRATION_EVENT_STATUS];
  message?: string;
  payloadDigest?: string;
}) {
  await IntegrationEvent.create(params);
}

export interface TestResult {
  ok: boolean;
  message: string;
}

/**
 * Test a connection. When the connector defines a real reachability probe and the required credentials are
 * present, this makes an actual authenticated GET and reports the provider's response. When credentials are
 * missing or the connector has no probe (e.g. webhook-only), it reports honestly rather than faking success.
 * Records a `test` IntegrationEvent either way.
 */
export async function testConnection(conn: IConnection): Promise<TestResult> {
  const connector = getConnector(conn.connectorId);
  let result: TestResult;

  if (!connector) {
    result = { ok: false, message: "Unknown connector." };
  } else if (!connector.testEndpoint) {
    // Webhook-only / send-only connectors: nothing to probe. "Valid" once the signing secret / URL is present.
    const missing = connector.credentials.filter((c) => c.secret && !conn.credentialRef?.[c.key]);
    result =
      missing.length === 0
        ? { ok: true, message: "Credentials stored. This connector is inbound/outbound-only — no live probe available; verify by sending a test event." }
        : { ok: false, message: `Missing: ${missing.map((m) => m.label).join(", ")}.` };
  } else {
    const creds = await resolveCredentials(conn);
    const authHeader = connector.testEndpoint.authHeader?.(creds);
    if (!authHeader || connector.credentials.some((c) => c.secret && c.key !== connector.webhook?.secretField && !creds[c.key])) {
      result = { ok: false, message: "Required credentials are not set." };
    } else {
      try {
        const res = await fetch(connector.testEndpoint.url, {
          method: connector.testEndpoint.method,
          headers: { Authorization: authHeader },
          // Bound the probe so a hung provider can't stall the request.
          signal: AbortSignal.timeout(8000),
        });
        result = res.ok
          ? { ok: true, message: `Connected — provider responded ${res.status}.` }
          : { ok: false, message: `Provider rejected credentials (HTTP ${res.status}).` };
      } catch (err) {
        result = { ok: false, message: err instanceof Error ? `Probe failed: ${err.message}` : "Probe failed." };
      }
    }
  }

  conn.status = result.ok ? CONNECTION_STATUS.CONNECTED : CONNECTION_STATUS.ERROR;
  conn.lastTestAt = new Date();
  conn.lastError = result.ok ? undefined : result.message;
  await conn.save();

  await logEvent({
    tenantId: conn.tenantId,
    integrationId: conn._id,
    connectorId: conn.connectorId,
    direction: INTEGRATION_EVENT_DIRECTION.TEST,
    eventType: "connection.test",
    status: result.ok ? INTEGRATION_EVENT_STATUS.SUCCESS : INTEGRATION_EVENT_STATUS.FAILED,
    message: result.message,
  });

  return result;
}
