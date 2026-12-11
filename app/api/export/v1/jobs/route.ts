import { NextRequest, NextResponse, after } from "next/server";
import ExportJob from "@/models/admin/ExportJob";
import { createExportJob, publicJob, runExportJobs } from "@/lib/export/jobs";
import { exportActor, exportError } from "@/lib/export/http";

export const maxDuration = 300;

/** GET /api/export/v1/jobs: this workspace's exports, newest first (§65.9, EXP-01). */
export async function GET() {
  const actor = await exportActor();
  if (actor instanceof NextResponse) return actor;
  const jobs = await ExportJob.find({ tenantId: actor.tenantId }).sort({ createdAt: -1 }).limit(100).lean();
  return NextResponse.json({ success: true, data: jobs.map(publicJob) });
}

/** POST /api/export/v1/jobs { kind }: queues an export; it runs after the response (and the `export-worker` job). */
export async function POST(req: NextRequest) {
  const actor = await exportActor();
  if (actor instanceof NextResponse) return actor;
  const body = (await req.json().catch(() => null)) as { kind?: unknown } | null;
  try {
    const job = await createExportJob(actor, body?.kind);
    try {
      after(() => runExportJobs({ budgetMs: 280_000 }).catch((e) => console.error(`Export runner failed: ${e instanceof Error ? e.message : String(e)}`)));
    } catch {
      // Outside a request scope (tests): the scheduler job picks it up.
    }
    return NextResponse.json({ success: true, data: publicJob(job.toObject()) }, { status: 202 });
  } catch (e) {
    return exportError(e);
  }
}
