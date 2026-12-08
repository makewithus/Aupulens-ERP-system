/**
 * ACC-09: repair orphaned `JournalEntry.lineIds[].accountId` references by re-homing
 * them to Suspense (`999910`, `suspense` role) inside a financial transaction.
 *
 * Defaults to DRY RUN (`--apply` is required to write changes).
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/accounting/repair-orphans.ts \
 *     --confirm-db=aupulens_test_x (--tenant=<id>[,<id>] | --all-tenants) [--apply] [--out=<dir>]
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
export function refuseUnsafeOrphanRun(env: Record<string, string | undefined>, argv: string[]): string | null {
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
  const refusal = refuseUnsafeOrphanRun(process.env, process.argv);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  assertScriptTarget({ devOnly: true });

  const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const apply = process.argv.includes("--apply");
  const outDir = path.resolve(arg("out") ?? "repair-orphans-report");

  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const { repairOrphanJournalLines } = await import("@/lib/accounting/repairOrphans");
    const JournalEntry = (await import("@/models/finance/JournalEntry")).default;

    const tenants = process.argv.includes("--all-tenants")
      ? ((await JournalEntry.distinct("tenantId")) as string[]).sort()
      : arg("tenant")!.split(",").map((t) => t.trim()).filter(Boolean);

    if (tenants.length === 0) console.log("No journal entries found in this database: nothing to inspect.");
    fs.mkdirSync(outDir, { recursive: true });

    for (const tenantId of tenants) {
      const report = await repairOrphanJournalLines(tenantId, { apply });
      const file = path.join(outDir, `${tenantId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2));
      const mode = report.dryRun ? "DRY-RUN" : "APPLIED";
      console.log(
        `[${mode}] ${tenantId}: ${report.counts.orphanLines} orphan line(s) across ${report.counts.scannedEntries} entry/entries` +
          (apply ? ` — repaired ${report.counts.repairedLines} line(s) into Suspense (${report.suspenseAccount?.code ?? "none"})` : "") +
          ` → ${file}`,
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

