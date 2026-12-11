/**
 * Profiling (§65.8 `POST /projects/:id/profile`, MIG-06, D26). Re-stages the project's CSV/Excel files with the
 * current saved column maps (so a map saved after upload applies with no other step) and describes each file:
 * how its headers mapped, which required template columns are missing, row and issue counts and a sample.
 */
import mongoose from "mongoose";
import { MigrationFile, MigrationStaging } from "@/models/admin/MigrationV2";
import { openForStaging } from "./projects";
import { stageMigrationFile } from "./staging";
import { missingRequired, TEMPLATES } from "./templates";

const SAMPLE = 5;

export async function profileProject(tenantId: string, projectId: string, userId: string, fileId?: string) {
  const project = await openForStaging(tenantId, projectId, userId);
  if (fileId && !mongoose.isValidObjectId(fileId)) return [];
  const files = await MigrationFile.find({ tenantId, projectId: project._id, detectedSource: { $in: ["csv", "xlsx", "xls"] }, ...(fileId ? { _id: fileId } : {}) })
    .select("_id")
    .sort({ createdAt: 1 })
    .lean();
  const out = [];
  for (const f of files) {
    const file = await stageMigrationFile(tenantId, f._id);
    const sample = await MigrationStaging.find({ tenantId, projectId: project._id, "lineage.fileId": file._id })
      .sort({ "lineage.row": 1 })
      .limit(SAMPLE)
      .select("fields issues lineage")
      .lean();
    const columns = file.stage.columns ?? [];
    out.push({
      fileId: file._id,
      name: file.name,
      entityType: file.entityType,
      template: Boolean(file.entityType && TEMPLATES[file.entityType]),
      dateFormat: file.dateFormat ?? "DD/MM/YYYY",
      columns,
      unmappedHeaders: columns.filter((c) => !c.key).map((c) => c.header),
      missingRequired: file.entityType && TEMPLATES[file.entityType] ? missingRequired(file.entityType, columns) : [],
      rows: file.stage.rows,
      withIssues: file.stage.withIssues,
      sample,
    });
  }
  return out;
}
