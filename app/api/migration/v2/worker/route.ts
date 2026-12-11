import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/db";
import { isValidMigrationWorkerSecret, MIGRATION_WORKER_SECRET_HEADER } from "@/lib/migration/workerAuth";
import { kickMigrationWorker, runMigrationWorker } from "@/lib/migration/v2/worker";

export const maxDuration = 300;

/**
 * POST /api/migration/v2/worker: internal (MIG-10). No browser session; middleware lets it through only with
 * CRON_SECRET in `x-migration-worker-secret`, checked again here. Runs one worker tick and chains the next while
 * work remains.
 */
export async function POST(req: NextRequest) {
  if (!isValidMigrationWorkerSecret(req.headers.get(MIGRATION_WORKER_SECRET_HEADER))) {
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  }
  await dbConnect();
  const result = await runMigrationWorker({ budgetMs: 240_000 });
  if (result.more) kickMigrationWorker(req.nextUrl.origin);
  return NextResponse.json({ success: true, data: result });
}
