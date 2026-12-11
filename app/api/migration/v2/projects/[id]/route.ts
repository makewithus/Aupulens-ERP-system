import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { MigrationFile, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import { migrationSession, unauthorized } from "@/lib/migration/v2/http";

/** GET /api/migration/v2/projects/:id: the project, its files and staged counts per entity type and status. */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const s = await migrationSession();
  if (!s) return unauthorized();
  const project = mongoose.isValidObjectId(id) ? await MigrationProject.findOne({ _id: id, tenantId: s.tenantId }).lean() : null;
  if (!project) return NextResponse.json({ success: false, code: "PROJECT_NOT_FOUND" }, { status: 404 });
  const [files, staged] = await Promise.all([
    MigrationFile.find({ tenantId: s.tenantId, projectId: project._id }).select("-ref").sort({ createdAt: -1 }).lean(),
    MigrationStaging.aggregate([
      { $match: { tenantId: s.tenantId, projectId: project._id } },
      { $group: { _id: { entityType: "$entityType", status: "$status" }, count: { $sum: 1 } } },
    ]),
  ]);
  return NextResponse.json({ success: true, data: { project, files, staged: staged.map((g) => ({ ...g._id, count: g.count })) } });
}
