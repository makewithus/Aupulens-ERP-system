/**
 * ACC-07 (+COA-04), M1 DRY RUN ONLY: writes a classification, M1 target mapping and duplicate report
 * per tenant (JSON) and prints a summary. It never writes to the database. Applying/renumbering requires
 * owner approval of the dry-run report.
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/accounting/classify-accounts.ts \
 *     --confirm-db=aupulens_test_x (--tenant=<id>[,<id>] | --all-tenants) [--additions=services,trading] [--out=<dir>]
 *
 * Safety: refuses the production clusters outright, refuses any database whose name is not recognisably
 * non-production (development-only target check), and needs --confirm-db naming the target.
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";

const PRODUCTION_HOSTS = /uchpvpd\.mongodb\.net|yliw2l1\.mongodb\.net/i;

/** Why this run must not start, or null. Pure; checked before any connection. */
export function refuseUnsafeRun(env: Record<string, string | undefined>, argv: string[]): string | null {
  if (argv.some((a) => /^--(apply|renumber|write)\b/.test(a))) {
    return "Refusing: this script is dry-run only. Applying classes or merges needs the owner's approval of the report, and renumbering waits for client decision D10.";
  }
  const uri = env.MONGODB_URI ?? "";
  const host = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri)?.[1] ?? "";
  if (PRODUCTION_HOSTS.test(host)) return "Refusing: MONGODB_URI points at a production cluster. This script never runs against production.";
  if (!argv.some((a) => a.startsWith("--tenant=")) && !argv.includes("--all-tenants")) {
    return "Choose tenants: --tenant=<id>[,<id>] or --all-tenants.";
  }
  return null;
}

async function main() {
  const refusal = refuseUnsafeRun(process.env, process.argv);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  assertScriptTarget({ devOnly: true }); // test/dev database names only, and --confirm-db must match
  const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const outDir = path.resolve(arg("out") ?? "classify-report");

  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    // Imported after connecting so the models bind to this connection.
    const { buildClassificationReport } = await import("@/lib/accounting/classifyAccounts");
    const { IN_COA_PACK, inStartingChart } = await import("@/lib/accounting/startingChart");
    const Account = (await import("@/models/finance/Account")).default;
    const rawAdditions = arg("additions")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
    const invalid = rawAdditions.filter((id) => !(id in IN_COA_PACK.additions));
    if (invalid.length) throw new Error(`Unknown starting chart additions: ${invalid.join(", ")}`);
    const targetChart = inStartingChart(rawAdditions as any[]);
    const tenants = process.argv.includes("--all-tenants")
      ? ((await Account.distinct("tenantId")) as string[]).sort()
      : arg("tenant")!.split(",").map((t) => t.trim()).filter(Boolean);

    if (tenants.length === 0) console.log("No accounts found in this database: nothing to classify.");
    fs.mkdirSync(outDir, { recursive: true });
    for (const tenantId of tenants) {
      const report = await buildClassificationReport(tenantId, { targetChart });
      const file = path.join(outDir, `${tenantId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2));
      const s = report.summary;
      console.log(
        `${tenantId}: ${s.accounts} accounts — keep ${s.keep}, classify ${s.classify}, merge ${s.merge}, review ${s.review}` +
          ` (suspense ${s.suspenseRouted}); ${s.duplicateGroups} duplicate groups; ${report.orphanLines.count} orphan lines → ${file}`,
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
