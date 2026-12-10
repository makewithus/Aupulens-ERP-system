/**
 * INT-05 migration: old `integrations` rows → `connections`. Keeps the _id and webhook token (provider URLs keep
 * working), moves each secret credential from its encrypted field into the vault, puts non-secret fields in
 * `config`, maps `enabled: false` to mode paused (else test), then strips `credentials` from the old row so no
 * credential stays in Mongo (AC-INT-05a). Idempotent: a row already migrated is skipped. A second row of the
 * same connector and tenant gets externalAccountId `legacy:<id>` (the unique key). Server only.
 */
import mongoose from "mongoose";
import { decrypt } from "@/lib/crypto";
import Connection from "@/models/shared/Connection";
import { getConnector } from "@/lib/integrations/registry";
import { getConnectConnector } from "./connectors";
import { secretName, secretVault } from "./secretVault";

type OldRow = { _id: mongoose.Types.ObjectId; tenantId: string; connectorId: string; name: string; status?: string; enabled?: boolean; credentials?: Record<string, string>; webhookToken: string; lastTestAt?: Date; lastEventAt?: Date; lastError?: string; createdBy: mongoose.Types.ObjectId; createdAt?: Date };
export type MigrationPlan = { id: string; tenantId: string; connectorId: string; action: "migrate" | "skip_done" | "skip_unknown_connector" | "strip_only"; secrets: string[]; undecryptable: string[] };

const legacy = () => mongoose.connection.db!.collection<OldRow>("integrations");

export async function migrateConnections(opts: { apply: boolean }): Promise<MigrationPlan[]> {
  const plans: MigrationPlan[] = [];
  const seen = new Set((await Connection.find({}, "tenantId connectorId externalAccountId").lean()).map((c) => `${c.tenantId}|${c.connectorId}|${c.externalAccountId}`));
  for await (const row of legacy().find({}).sort({ createdAt: 1, _id: 1 })) {
    const id = String(row._id);
    const connector = getConnector(row.connectorId);
    const stored = row.credentials ?? {};
    const done = await Connection.exists({ _id: row._id });
    const plan: MigrationPlan = { id, tenantId: row.tenantId, connectorId: row.connectorId, action: "migrate", secrets: [], undecryptable: [] };
    if (!connector) plan.action = "skip_unknown_connector";
    else if (done) plan.action = Object.keys(stored).length ? "strip_only" : "skip_done";
    const secretFields = (connector?.credentials ?? []).filter((f) => f.secret && stored[f.key]);
    for (const f of secretFields) {
      try {
        decrypt(stored[f.key]);
        plan.secrets.push(f.key);
      } catch {
        plan.undecryptable.push(f.key);
      }
    }
    plans.push(plan);
    if (!opts.apply || plan.action.startsWith("skip")) continue;

    if (plan.action === "migrate") {
      const vault = secretVault();
      const credentialRef: Record<string, string> = {};
      for (const key of plan.secrets) {
        const name = secretName(id, key);
        await vault.set(row.tenantId, name, decrypt(stored[key]));
        credentialRef[key] = name;
      }
      const config = Object.fromEntries((connector!.credentials ?? []).filter((f) => !f.secret && stored[f.key]).map((f) => [f.key, stored[f.key]]));
      let externalAccountId = "";
      if (seen.has(`${row.tenantId}|${row.connectorId}|`)) externalAccountId = `legacy:${id}`;
      seen.add(`${row.tenantId}|${row.connectorId}|${externalAccountId}`);
      const paused = row.enabled === false;
      await new Connection({
        _id: row._id, tenantId: row.tenantId, entityId: row.tenantId, connectorId: row.connectorId,
        connectorVersion: getConnectConnector(row.connectorId)?.manifest.version ?? "0.0.0", externalAccountId, name: row.name,
        mode: paused ? "paused" : "test", resumeMode: "test", status: row.status ?? "disconnected", credentialRef, config,
        webhookToken: row.webhookToken, lastTestAt: row.lastTestAt, lastEventAt: row.lastEventAt, lastError: row.lastError, createdBy: row.createdBy,
      }).save();
    }
    // Only after the connection (and its vault secrets) exist: no credential value stays in Mongo.
    await legacy().updateOne({ _id: row._id }, { $unset: { credentials: "" }, $set: { migratedToConnection: true } });
  }
  return plans;
}
