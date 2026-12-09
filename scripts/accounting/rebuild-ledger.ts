/**
 * D13 / F16: cut existing tenants over to the ACC-10 ledger store (Finance tech guide migration M2/M3).
 *
 * Dry run (default): reports posted journals vs `journal_lines` / `ledger_balances` (INV-3) and the flag; writes nothing.
 * `--apply`: per tenant, rebuilds the store in batches (no whole-tenant transaction), checks INV-3, then sets
 * `Organization.settings.ledger.v2.reports = true`. A tenant that fails keeps its flag off; the others continue.
 * Run it with finance writes paused: a posting that lands mid-rebuild fails the INV-3 check (rerun to fix).
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/accounting/rebuild-ledger.ts \
 *     --confirm-db=aupulens_test_x (--tenant=<id>[,<id>] | --all-tenants) [--apply] [--batch=<n>] [--out=<dir>]
 *
 * Safety: refuses production clusters outright, refuses non-dev database names (`devOnly: true`),
 * and requires `--confirm-db` matching the database name in `MONGODB_URI`.
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";

const PRODUCTION_HOSTS = /uchpvpd\.mongodb\.net|yliw2l1\.mongodb\.net/i;

/** Pure pre-connection safety gate checked before any Mongo connection is attempted. */
export function refuseUnsafeLedgerRebuild(env: Record<string, string | undefined>, argv: string[]): string | null {
  const uri = env.MONGODB_URI ?? "";
  const host = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri)?.[1] ?? "";
  if (PRODUCTION_HOSTS.test(host)) {
    return "Refusing: MONGODB_URI points at a production cluster. This script never runs against production.";
  }
  if (!argv.some((a) => a.startsWith("--tenant=")) && !argv.includes("--all-tenants")) {
    return "Choose tenants: --tenant=<id>[,<id>] or --all-tenants.";
  }
  return null;
}

async function main() {
  const refusal = refuseUnsafeLedgerRebuild(process.env, process.argv);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  assertScriptTarget({ devOnly: true });

  const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const apply = process.argv.includes("--apply");
  const batchSize = arg("batch") ? Number(arg("batch")) : undefined;
  const outDir = path.resolve(arg("out") ?? "rebuild-ledger-report");

  await mongoose.connect(process.env.MONGODB_URI!);
  let failures = 0;
  try {
    const { cutOverTenantLedger } = await import("@/lib/accounting/ledgerCutover");
    const JournalEntry = (await import("@/models/finance/JournalEntry")).default;

    const tenants = process.argv.includes("--all-tenants")
      ? ((await JournalEntry.distinct("tenantId")) as string[]).sort()
      : arg("tenant")!.split(",").map((t) => t.trim()).filter(Boolean);

    if (tenants.length === 0) console.log("No journal entries found in this database: nothing to inspect.");
    fs.mkdirSync(outDir, { recursive: true });

    for (const tenantId of tenants) {
      const file = path.join(outDir, `${tenantId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
      try {
        const report = await cutOverTenantLedger(tenantId, { apply, batchSize });
        fs.writeFileSync(file, JSON.stringify(report, null, 2));
        const inv3 = report.inv3After ?? report.inv3Before;
        console.log(
          `[${report.dryRun ? "DRY-RUN" : "APPLIED"}] ${tenantId}: INV-3 ${inv3.ok ? "ok" : "DRIFT"} ` +
            `(journal lines ${inv3.entryLineCount}, journal_lines ${inv3.lineCount}, balances ${inv3.balanceLineCount}); ` +
            `flag ${report.flagBefore} -> ${report.flagAfter}` +
            (report.organizationFound ? "" : " (no organisation: cannot be flagged)") +
            ` → ${file}`,
        );
      } catch (error) {
        failures += 1;
        const message = error instanceof Error ? error.message : String(error);
        fs.writeFileSync(file, JSON.stringify({ tenantId, error: message }, null, 2));
        console.error(`[FAILED] ${tenantId}: ${message}`);
      }
    }
  } finally {
    await mongoose.disconnect();
  }
  if (failures) process.exit(1);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
