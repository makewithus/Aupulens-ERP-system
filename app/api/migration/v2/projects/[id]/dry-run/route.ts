import { NextResponse } from "next/server";
import { queueDryRun } from "@/lib/migration/v2/dryRun";
import { kickMigrationWorker } from "@/lib/migration/v2/worker";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * POST /api/migration/v2/projects/:id/dry-run: queues the dry run of a validated project and returns its run id
 * (202). The migration worker (MIG-10) starts it in the project's sandbox database (MIG-09); poll GET .../recon.
 */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    const run = await queueDryRun(s.tenantId, id, s.userId);
    kickMigrationWorker(new URL(req.url).origin);
    return NextResponse.json({ success: true, data: { runId: run._id, status: run.status } }, { status: 202 });
  } catch (e) {
    return migrationError(e);
  }
}
