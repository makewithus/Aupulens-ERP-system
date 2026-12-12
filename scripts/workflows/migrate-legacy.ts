/**
 * PLT-09: Migrate CrmAutomationRule, CrmWorkflowDefinition, and pre-P5 Studio Workflow rows
 * into the unified `Workflow` engine (`lib/workflows/migrate.ts`). Dry run by default.
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/workflows/migrate-legacy.ts --confirm-db=aupulens_test_x [--apply] [--tenant=<tenantId>]
 */
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";
import { migrateLegacyWorkflows } from "@/lib/workflows/migrate";

async function main() {
  assertScriptTarget({ devOnly: false });
  const apply = process.argv.includes("--apply");
  const tenantArg = process.argv.find((a) => a.startsWith("--tenant="))?.slice("--tenant=".length);

  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const res = await migrateLegacyWorkflows(tenantArg, { apply });
    console.log(JSON.stringify(res, null, 2));
    if (!apply) console.log("Dry run: nothing written. Re-run with --apply to migrate.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
});

