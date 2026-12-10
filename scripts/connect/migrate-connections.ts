/**
 * INT-05: move `integrations` rows to `connections`, secrets to the vault (lib/connect/migrateConnections.ts).
 * Dry run by default (prints the plan, writes nothing); `--apply` migrates. Needs ENCRYPTION_KEY (old secrets)
 * and, for Azure Key Vault, AZURE_KEY_VAULT_URL + AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET.
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/connect/migrate-connections.ts --confirm-db=aupulens_test_x [--apply]
 */
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";
import { migrateConnections } from "@/lib/connect/migrateConnections";

async function main() {
  assertScriptTarget({ devOnly: false });
  const apply = process.argv.includes("--apply");
  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const plans = await migrateConnections({ apply });
    for (const p of plans) console.log(`${p.id} ${p.tenantId} ${p.connectorId}: ${p.action}; secrets ${p.secrets.join(", ") || "none"}${p.undecryptable.length ? `; NOT decryptable (left out): ${p.undecryptable.join(", ")}` : ""}`);
    console.log(apply ? `Migrated ${plans.filter((p) => p.action === "migrate").length} connection(s).` : "Dry run: nothing written. Re-run with --apply.");
    if (plans.some((p) => p.undecryptable.length)) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
