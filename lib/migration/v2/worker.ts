/**
 * Migration v2 worker (§65.8 interim runtime, MIG-10, D28): drives a project without an open browser tab. One tick,
 * within its budget: stages files uploaded straight to Blob (`queued`), starts queued dry runs in their own process
 * (the dry run must own its default connection, which is the sandbox database), and runs commit slices on the live
 * connection. Each run is held by a lease, so ticks from the chain and from the scheduler never run it twice.
 * Triggers: the internal route `POST /api/migration/v2/worker` (CRON_SECRET header, chained while work remains) and
 * the scheduler job `migration-worker` (re-kicks stalled projects every minute).
 * shortcut: a dry run is spawned as `npx tsx scripts/migration/dry-run.ts` on the worker host; a serverless host
 * cannot spawn it, so the run waits (queued) for the §65.8 Container Apps job or a manual start of the CLI.
 */
import { spawn } from "child_process";
import { after } from "next/server";
import mongoose from "mongoose";
import { MigrationFile, MigrationRun } from "@/models/admin/MigrationV2";
import { MIGRATION_WORKER_SECRET_HEADER } from "@/lib/migration/workerAuth";
import { stageMigrationFile } from "./staging";
import { runCommitSlice } from "./commit";

const DRY_RUN_LEASE_MS = 15 * 60_000;
export const MIGRATION_V2_WORKER_PATH = "/api/migration/v2/worker";

function spawnDryRun(runId: string) {
  const liveDb = mongoose.connection.name;
  if (!/^[A-Za-z0-9_-]+$/.test(liveDb) || !mongoose.isValidObjectId(runId)) throw new Error("Cannot start the dry-run worker for this database.");
  const child = spawn("npx", ["tsx", "scripts/migration/dry-run.ts", `--run=${runId}`, `--confirm-db=${liveDb}`], {
    cwd: process.cwd(), env: process.env, detached: true, stdio: "ignore", shell: process.platform === "win32",
  });
  child.on("error", (e) => console.error(`Migration dry run ${runId} could not start: ${e.message}`));
  child.unref();
}

/** One worker tick. `more` tells the caller to chain another tick. */
export async function runMigrationWorker({ budgetMs = 50_000, spawnDryRuns = true }: { budgetMs?: number; spawnDryRuns?: boolean } = {}) {
  const deadline = Date.now() + budgetMs;
  const out = { staged: 0, dryRunsStarted: 0, commitSlices: 0, more: false, errors: [] as string[] };

  // 1. Direct uploads waiting to be staged; claimed atomically so two ticks never stage one file.
  while (Date.now() < deadline) {
    const file = await MigrationFile.findOneAndUpdate({ "stage.status": "queued" }, { $set: { "stage.status": "staging" } }, { new: true }).select("tenantId").lean();
    if (!file) break;
    try {
      await stageMigrationFile(file.tenantId, file._id);
      out.staged += 1;
    } catch (e) {
      out.errors.push(`file ${String(file._id)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. Queued dry runs: hand each to its own process; the lease stops a second spawn while it starts.
  if (spawnDryRuns) {
    for (const run of await MigrationRun.find({ kind: "dry_run", status: "queued", $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date() } }] }).select("_id").limit(5).lean()) {
      const held = await MigrationRun.updateOne({ _id: run._id, status: "queued", $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date() } }] }, { $set: { leaseUntil: new Date(Date.now() + DRY_RUN_LEASE_MS) } });
      if (held.modifiedCount !== 1) continue;
      try {
        spawnDryRun(String(run._id));
        out.dryRunsStarted += 1;
      } catch (e) {
        out.errors.push(`dry run ${String(run._id)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // 3. Commit slices until the budget is spent.
  while (Date.now() < deadline - 5_000) {
    const run = await MigrationRun.findOne({ kind: "commit", status: { $in: ["queued", "running"] }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: new Date() } }] }).select("_id").lean();
    if (!run) break;
    try {
      const r = await runCommitSlice(run._id, deadline - Date.now() - 5_000);
      if (r.claimed) out.commitSlices += 1;
      if (r.claimed && !r.done) out.more = true;
    } catch (e) {
      out.errors.push(`commit ${String(run._id)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!out.more) out.more = Boolean(await MigrationFile.exists({ "stage.status": "queued" })) || Boolean(await MigrationRun.exists({ kind: "commit", status: { $in: ["queued", "running"] }, leaseUntil: null }));
  return out;
}

/** After the response: calls the worker route with CRON_SECRET (no browser session). Without the secret the scheduler picks the work up. */
export function kickMigrationWorker(origin: string) {
  const kick = async () => {
    const secret = process.env.CRON_SECRET;
    if (!secret) return;
    try {
      await fetch(`${origin}${MIGRATION_V2_WORKER_PATH}`, { method: "POST", headers: { [MIGRATION_WORKER_SECRET_HEADER]: secret } });
    } catch (e) {
      console.error(`Migration worker kick failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  try {
    after(kick);
  } catch {
    // Outside a request (scripts, tests): the scheduler's next tick picks the work up.
  }
}
