import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { markBatchFailed, processMigrationWorker, scheduleWorkerChunk } from "@/lib/migration/worker";
import { isValidMigrationWorkerSecret, MIGRATION_WORKER_SECRET_HEADER } from "@/lib/migration/workerAuth";
import MigrationBatch from "@/models/admin/MigrationBatch";
import { productionMigrationError } from "@/lib/migration/errors";

const WORKER_CHUNK_LIMIT = 50;
const WORKER_TIME_BUDGET_MS = 1500;

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  let body: { workerLock?: string; idleHops?: number } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  await dbConnect();
  if (!session?.user?.tenantId) {
    // MIG-01: the worker's own chained call. It carries CRON_SECRET (refused when
    // unset) and the batch's current workerLock; it never runs as a user.
    if (!isValidMigrationWorkerSecret(req.headers.get(MIGRATION_WORKER_SECRET_HEADER)) || typeof body.workerLock !== "string" || !body.workerLock) {
      return NextResponse.json({ success: false }, { status: 401 });
    }
    const chained = await MigrationBatch.findOne({ _id: id, workerLock: body.workerLock }).select("_id status").lean();
    if (!chained) return NextResponse.json({ success: false }, { status: 404 });
    if (chained.status !== "validating" && chained.status !== "running") {
      return NextResponse.json({ success: true, message: "Worker not needed right now.", done: true });
    }
    scheduleWorkerChunk(id, body.workerLock, req.nextUrl.origin, Number(body.idleHops) || 0);
    return NextResponse.json({ success: true, message: "Worker chunk scheduled." }, { status: 202 });
  }

  const batch = await MigrationBatch.findOne({ _id: id, tenantId: session.user.tenantId });
  if (!batch) return NextResponse.json({ success: false }, { status: 404 });

  if (batch.status !== "validating" && batch.status !== "running") {
    return NextResponse.json({ success: true, message: "Worker not needed right now.", done: true });
  }

  try {
    const startedAt = Date.now();
    let done = false;
    let processed = 0;
    let iterations = 0;

    while (!done && Date.now() - startedAt < WORKER_TIME_BUDGET_MS) {
      const result = await processMigrationWorker(id, WORKER_CHUNK_LIMIT);
      done = result.done;
      processed += result.processed || 0;
      iterations += 1;
      if (result.processed === 0) break;
    }

    return NextResponse.json({
      success: true,
      message: done ? "Worker completed." : "Worker processed a chunk.",
      done,
      processed,
      iterations,
    });
  } catch (err: any) {
    await markBatchFailed(id, err);
    return NextResponse.json({ success: false, message: productionMigrationError(err), done: true }, { status: 200 });
  }
}
