import mongoose, { Model, Schema } from "mongoose";

/**
 * §64.5 `connections` (INT-05; replaces `Integration`): one configured connector for a tenant and entity.
 *  - Secrets are never stored here, not even encrypted: `credentialRef` maps a secret field to its vault
 *    name (`lib/connect/secretVault.ts`, AC-INT-05a). Non-secret fields (key id, shop domain) sit in `config`.
 *  - `mode`: test, shadow, live or paused. Paused keeps receiving and storing events but never posts (the
 *    kill switch). Live needs the clearing, fee and bank accounts (AC-INT-05b). Mode changes go through
 *    `save()` (the validate hook below); updates that touch `mode` are refused.
 * Existing `integrations` rows move here with `scripts/connect/migrate-connections.ts`.
 */
export const CONNECTION_MODES = ["test", "shadow", "live", "paused"] as const;
export type ConnectionMode = (typeof CONNECTION_MODES)[number];
export const CONNECTION_STATUS = { DISCONNECTED: "disconnected", CONNECTED: "connected", ERROR: "error" } as const;
export type ConnectionStatus = (typeof CONNECTION_STATUS)[keyof typeof CONNECTION_STATUS];
/** Account settings a live connection needs (AC-INT-05b). */
export const LIVE_REQUIRED_ACCOUNTS = ["clearingAccountId", "feeAccountId", "bankAccountId"] as const;

export type ConnectionSettings = {
  clearingAccountId?: mongoose.Types.ObjectId | null;
  feeAccountId?: mongoose.Types.ObjectId | null;
  inTransitAccountId?: mongoose.Types.ObjectId | null;
  disputeAccountId?: mongoose.Types.ObjectId | null;
  bankAccountId?: mongoose.Types.ObjectId | null;
  defaultTaxCodes?: Record<string, string>;
};

export interface IConnection extends mongoose.Document {
  tenantId: string;
  /** Entity scope is the tenant until entities carry their own connections. */
  entityId: string;
  connectorId: string;
  connectorVersion: string;
  /** Provider account (merchant id); "" when the connector has none. */
  externalAccountId: string;
  name: string;
  mode: ConnectionMode;
  /** The mode to return to when a paused connection resumes. */
  resumeMode: Exclude<ConnectionMode, "paused">;
  status: ConnectionStatus;
  cutoverAt: Date | null;
  settings: ConnectionSettings;
  /** Secret field key → vault secret name. Never a value. */
  credentialRef: Record<string, string>;
  /** Non-secret credential fields (key id, shop domain, phone number id). */
  config: Record<string, string>;
  oauthExpiresAt: Date | null;
  webhookToken: string;
  lastEventAt?: Date;
  lastGapFillAt?: Date;
  lastTestAt?: Date;
  lastError?: string;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const accountRef = { type: Schema.Types.ObjectId, ref: "Account", default: null };

const ConnectionSchema = new Schema<IConnection>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, required: true },
    connectorId: { type: String, required: true },
    connectorVersion: { type: String, required: true },
    externalAccountId: { type: String, default: "" },
    name: { type: String, required: true, trim: true },
    mode: { type: String, enum: CONNECTION_MODES, required: true, default: "test" },
    resumeMode: { type: String, enum: ["test", "shadow", "live"], required: true, default: "test" },
    status: { type: String, enum: Object.values(CONNECTION_STATUS), default: CONNECTION_STATUS.DISCONNECTED },
    cutoverAt: { type: Date, default: null },
    settings: {
      clearingAccountId: accountRef,
      feeAccountId: accountRef,
      inTransitAccountId: accountRef,
      disputeAccountId: accountRef,
      bankAccountId: accountRef,
      defaultTaxCodes: { type: Schema.Types.Mixed, default: {} },
    },
    credentialRef: { type: Schema.Types.Mixed, default: {} },
    config: { type: Schema.Types.Mixed, default: {} },
    oauthExpiresAt: { type: Date, default: null },
    webhookToken: { type: String, required: true },
    lastEventAt: Date,
    lastGapFillAt: Date,
    lastTestAt: Date,
    lastError: String,
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true, collection: "connections", minimize: false },
);

ConnectionSchema.index({ tenantId: 1, entityId: 1, connectorId: 1, externalAccountId: 1 }, { unique: true });
ConnectionSchema.index({ tenantId: 1, createdAt: -1 });
ConnectionSchema.index({ webhookToken: 1 });

/** Live (or resuming to live) without the required accounts: the missing keys. */
export function liveGaps(c: Pick<IConnection, "mode" | "resumeMode" | "settings" | "connectorId">): string[] {
  const live = c.mode === "live" || (c.mode === "paused" && c.resumeMode === "live");
  // A bank statement connection is one bank account: it has no gateway clearing or fee account (INT-10).
  const required = c.connectorId === "bank_statement" ? (["bankAccountId"] as const) : LIVE_REQUIRED_ACCOUNTS;
  return live ? required.filter((k) => !c.settings?.[k]) : [];
}

ConnectionSchema.pre("validate", function () {
  const gaps = liveGaps(this);
  if (gaps.length) this.invalidate("mode", `LIVE_NEEDS_ACCOUNTS: live needs ${gaps.join(", ")}.`);
  // Secret values never land here (AC-INT-05a): refs must be vault names.
  const refs = Object.values(this.credentialRef ?? {});
  if (refs.some((r) => typeof r !== "string" || !/^[0-9a-zA-Z-]{1,127}$/.test(r))) this.invalidate("credentialRef", "credentialRef holds vault secret names only.");
});

const GUARDED = new Set(["mode", "resumeMode", "settings", "credentialRef"]);
ConnectionSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function () {
  const u = (this.getUpdate() ?? {}) as Record<string, unknown>;
  const roots = Array.isArray(u) ? ["<pipeline>"] : Object.entries(u).filter(([k]) => k !== "$setOnInsert").flatMap(([k, v]) => (k.startsWith("$") ? Object.keys((v as object) ?? {}) : [k])).map((p) => p.split(".")[0]);
  const bad = roots.filter((r) => GUARDED.has(r) || r === "<pipeline>");
  if (bad.length) throw new Error(`CONNECTION_SAVE_ONLY: change ${bad.join(", ")} through save() so the live-mode check runs.`);
});

const Connection: Model<IConnection> = (mongoose.models.Connection as Model<IConnection>) || mongoose.model<IConnection>("Connection", ConnectionSchema);
export default Connection;
