import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { MigrationProject, MigrationRecon, MigrationRun } from "@/models/admin/MigrationV2";
import { migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * GET /api/migration/v2/projects/:id/recon[?runId=&differences=1&check=]: a dry run's status and its §65.5
 * reconciliation lines (the latest run unless runId is given), MIG-09.
 */
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const project = mongoose.isValidObjectId(id) ? await MigrationProject.findOne({ _id: id, tenantId: s.tenantId }).select("status").lean() : null;
  if (!project) return NextResponse.json({ success: false, code: "PROJECT_NOT_FOUND" }, { status: 404 });
  const q = req.nextUrl.searchParams;
  const runId = q.get("runId");
  const run = await MigrationRun.findOne({ tenantId: s.tenantId, projectId: project._id, ...(runId && mongoose.isValidObjectId(runId) ? { _id: runId } : {}) })
    .sort({ createdAt: -1 })
    .lean();
  if (!run) return NextResponse.json({ success: true, data: { status: project.status, run: null, lines: [] } });
  const lines = await MigrationRecon.find({
    tenantId: s.tenantId,
    runId: run._id,
    ...(q.get("differences") === "1" ? { differenceMinor: { $ne: 0 } } : {}),
    ...(q.get("check") ? { check: q.get("check") } : {}),
  })
    .sort({ check: 1, key: 1 })
    .limit(5000)
    .lean();
  return NextResponse.json({ success: true, data: { status: project.status, run, lines } });
}
