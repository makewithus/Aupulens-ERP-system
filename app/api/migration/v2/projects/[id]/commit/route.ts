import { NextResponse } from "next/server";
import { queueCommit } from "@/lib/migration/v2/commit";
import { kickMigrationWorker } from "@/lib/migration/v2/worker";
import { migrationError, migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * POST /api/migration/v2/projects/:id/commit: queues (or resumes) the commit of an approved project and returns its
 * run id (202). The migration worker writes it in slices; poll GET .../recon for progress and the live report.
 */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  try {
    const run = await queueCommit(s.tenantId, id, s.userId);
    kickMigrationWorker(new URL(req.url).origin);
    return NextResponse.json({ success: true, data: { runId: run._id, status: run.status } }, { status: 202 });
  } catch (e) {
    return migrationError(e);
  }
}
