/**
 * Audit and safely clean pre-§61.14 historical anomalies (dry-run by default).
 * Never mutates posted JournalEntry rows (respects H-12 immutability); `--apply` only clears
 * pre-COR-24 stub/sandbox IRN metadata (the report keeps the old values) so invoices can be re-registered on a live GSP.
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/accounting/repair-cor-history.ts \
 *     --confirm-db=aupulens_test_x (--tenant=<id>[,<id>] | --all-tenants) [--apply] [--out=<dir>]
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";

const PRODUCTION_HOSTS = /uchpvpd\.mongodb\.net|yliw2l1\.mongodb\.net/i;

export function refuseUnsafeCorRepairRun(env: Record<string, string | undefined>, argv: string[]): string | null {
  if (PRODUCTION_HOSTS.test(env.MONGODB_URI ?? "")) {
    return "Refusing: MONGODB_URI points at a production cluster. This script never runs against production.";
  }
  if (!argv.some((a) => a.startsWith("--tenant=")) && !argv.includes("--all-tenants")) {
    return "Choose tenants: --tenant=<id>[,<id>] or --all-tenants.";
  }
  return null;
}

async function main() {
  const refusal = refuseUnsafeCorRepairRun(process.env, process.argv);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  assertScriptTarget({ devOnly: true });

  const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const apply = process.argv.includes("--apply");
  const outDir = path.resolve(arg("out") ?? "repair-cor-history-report");

  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const { auditAndRepairCorHistory } = await import("@/lib/accounting/repairCorHistory");
    const Organization = (await import("@/models/admin/Organization")).default;

    const tenants = process.argv.includes("--all-tenants")
      ? ((await Organization.distinct("subdomain")) as string[]).filter(Boolean).sort()
      : arg("tenant")!.split(",").map((t) => t.trim()).filter(Boolean);

    fs.mkdirSync(outDir, { recursive: true });
    for (const tenantId of tenants) {
      const report = await auditAndRepairCorHistory(tenantId, { apply });
      const file = path.join(outDir, `${tenantId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2));
      const mode = report.dryRun ? "DRY-RUN" : "APPLIED";
      console.log(
        `[${mode}] ${tenantId}: fxUnitRate=(fin:${report.fxAtUnitRate.financeInvoices.length}, sales:${report.fxAtUnitRate.salesInvoices.length}), ` +
          `dupDep=${report.duplicateDepreciation.length}, stubIrn=(einv:${report.stubEinvoices.einvoiceDocs.length}, sales:${report.stubEinvoices.salesInvoices.length}) → ${file}`,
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

