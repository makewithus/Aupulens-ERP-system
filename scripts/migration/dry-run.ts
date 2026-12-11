/**
 * Migration dry-run worker (§65.5, MIG-09, D27): executes one queued run inside the project's sandbox database.
 *
 *   npx tsx scripts/migration/dry-run.ts --run=<run id> --confirm-db=<live database>
 *
 * MONGODB_URI is the live database (only its migration_* collections are touched, through a separate connection).
 * Before anything connects, MONGODB_URI is pointed at `<live db>_mig_<project id>`, so every business model, the
 * posting engine and the guard run against the sandbox only (AC-MIG-09a).
 */
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";

async function main() {
  const liveDb = assertScriptTarget({ devOnly: false });
  const runId = process.argv.find((a) => a.startsWith("--run="))?.slice(6) ?? "";
  if (!mongoose.isValidObjectId(runId)) throw new Error("Pass --run=<run id>.");
  const liveUri = process.env.MONGODB_URI!;
  const live = await mongoose.createConnection(liveUri).asPromise();
  try {
    const { migrationModelsOn, sandboxDbName, withDatabase } = await import("@/lib/migration/v2/dryRun");
    const models = migrationModelsOn(live);
    const run = await models.Run.findById(runId).select("projectId status").lean<{ projectId: mongoose.Types.ObjectId; status: string }>();
    if (!run || run.status !== "queued") throw new Error("No queued run with that id.");
    // From here on the default connection (every business model) is the sandbox database.
    process.env.MONGODB_URI = withDatabase(liveUri, sandboxDbName(liveDb, String(run.projectId)));
    const { default: dbConnect } = await import("@/lib/db");
    await dbConnect();
    const { executeDryRun } = await import("@/lib/migration/v2/dryRun");
    const result = await executeDryRun(runId, models);
    console.log(`Dry run ${runId}: ${result.passed ? "passed" : `failed with ${result.differences} difference(s)`}.`);
  } finally {
    await live.close();
    await mongoose.disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
