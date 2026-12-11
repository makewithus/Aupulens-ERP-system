import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import { migrationSession, unauthorized } from "@/lib/migration/v2/http";

/**
 * GET /api/migration/v2/projects/:id/issues[?ruleId=&severity=block|warn&entityType=&after=<row id>&limit=]: the
 * last validation summary, project-level issues and staged rows with issues, paged by row id (MIG-07).
 */
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const project = mongoose.isValidObjectId(id) ? await MigrationProject.findOne({ _id: id, tenantId: s.tenantId }).select("status validation").lean() : null;
  if (!project) return NextResponse.json({ success: false, code: "PROJECT_NOT_FOUND" }, { status: 404 });
  const q = req.nextUrl.searchParams;
  const limit = Math.min(Math.max(Number(q.get("limit")) || 100, 1), 500);
  const after = q.get("after");
  const severity = q.get("severity");
  const issueMatch = { ...(q.get("ruleId") ? { ruleId: q.get("ruleId") } : {}), ...(severity === "block" || severity === "warn" ? { severity } : {}) };
  const rows = await MigrationStaging.find({
    tenantId: s.tenantId,
    projectId: project._id,
    status: "issues",
    ...(Object.keys(issueMatch).length ? { issues: { $elemMatch: issueMatch } } : {}),
    ...(q.get("entityType") ? { entityType: q.get("entityType") } : {}),
    ...(after && mongoose.isValidObjectId(after) ? { _id: { $gt: new mongoose.Types.ObjectId(after) } } : {}),
  })
    .sort({ _id: 1 })
    .limit(limit)
    .select("entityType sourceKey lineage issues")
    .lean();
  return NextResponse.json({
    success: true,
    data: { status: project.status, validation: project.validation, rows, next: rows.length === limit ? rows[rows.length - 1]._id : null },
  });
}
