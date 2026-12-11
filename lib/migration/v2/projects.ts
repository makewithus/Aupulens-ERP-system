/**
 * Migration project lifecycle (§65.8, MIG-03, D25). Status changes only here, atomically and only along
 * `NEXT`; no route accepts a status from the client. A new file sends a validated, dry-run or approved project
 * back to `staging`, because its checks no longer describe the data. Nothing is final until `signed_off`.
 */
import mongoose from "mongoose";
import { MigrationProject, type MigrationProjectStatus } from "@/models/admin/MigrationV2";

export const NEXT: Record<MigrationProjectStatus, readonly MigrationProjectStatus[]> = {
  draft: ["staging"],
  staging: ["validated"],
  validated: ["staging", "dry_run_passed"],
  dry_run_passed: ["staging", "approved"],
  approved: ["staging", "committing"],
  committing: ["committed", "rolled_back"],
  committed: ["signed_off", "rolled_back"],
  // Post-go-live rollback (§65.6 form 2) reverses a signed-off migration; nothing else leaves signed_off.
  signed_off: ["rolled_back"],
  rolled_back: [],
};

export class MigrationProjectError extends Error {
  constructor(public readonly status: 404 | 409, public readonly code: string, message: string) {
    super(message);
    this.name = "MigrationProjectError";
  }
}

export const projectNotFound = () => new MigrationProjectError(404, "PROJECT_NOT_FOUND", "Migration project not found.");

/** Moves a project to `to` if its current status allows it; otherwise 404 or 409 INVALID_TRANSITION. */
export async function transitionProject(tenantId: string, projectId: string, to: MigrationProjectStatus, by: string, Project = MigrationProject) {
  if (!mongoose.isValidObjectId(projectId)) throw projectNotFound();
  const from = (Object.keys(NEXT) as MigrationProjectStatus[]).filter((s) => NEXT[s].includes(to));
  for (;;) {
    const current = await Project.findOne({ _id: projectId, tenantId }).select("status").lean();
    if (!current) throw projectNotFound();
    if (!from.includes(current.status)) {
      throw new MigrationProjectError(409, "INVALID_TRANSITION", `A ${current.status} project cannot move to ${to}.`);
    }
    // Conditional on the status read, so two concurrent moves cannot both pass.
    const moved = await Project.findOneAndUpdate(
      { _id: projectId, tenantId, status: current.status },
      { $set: { status: to }, $push: { statusHistory: { from: current.status, to, by, at: new Date() } } },
      { new: true },
    ).lean();
    if (moved) return moved;
  }
}

/** A project that can take a new file, moved to `staging` if needed. */
export async function openForStaging(tenantId: string, projectId: string, by: string) {
  if (!mongoose.isValidObjectId(projectId)) throw projectNotFound();
  const project = await MigrationProject.findOne({ _id: projectId, tenantId }).lean();
  if (!project) throw projectNotFound();
  return project.status === "staging" ? project : transitionProject(tenantId, projectId, "staging", by);
}
