import Organization from "@/models/admin/Organization";
import Project from "@/models/shared/Project";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { ensureProjectDimension, getProjectPortfolio } from "@/lib/projects/projectsKernel";
import { PROJECT_STATUS } from "@/lib/constants/statuses";

/**
 * PRJ-08 (Cross-module 12): Projects migration PJM1..PJM3:
 * - PJM1: Existing projects receive contractType: 'internal' (when unset), Project dimension, mapped status
 * - PJM2: Compute live /projects/portfolio baseline summary
 * - PJM3: Backfill `projectId` / `dims.project` tag on open ManufacturingOrders linked to Projects
 */

export interface ProjectsMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    pjm1_projectsBackfilled: number;
    pjm2_portfolioProjects: number;
    pjm3_manufacturingOrdersTagged: number;
    pjm_kernelEnabled: boolean;
  };
}

export async function runProjectsMigration(input: {
  tenantId: string;
  apply?: boolean;
}): Promise<ProjectsMigrationReport> {
  const { tenantId } = input;
  const apply = Boolean(input.apply);

  const [org, projects] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.kernel.projects.enabled").lean<any>(),
    Project.find({ tenantId }).lean<any[]>(),
  ]);

  let pjm1 = 0;
  for (const p of projects) {
    if (!p.dimensionCode || !p.contractType) {
      pjm1 += 1;
      if (apply) {
        const { dimensionCode, dimensionId } = await ensureProjectDimension(tenantId, p);
        const mappedStatus = (p.status as string) === "in_progress" ? PROJECT_STATUS.ACTIVE : p.status;
        await Project.updateOne(
          { _id: p._id, tenantId },
          {
            $set: {
              dimensionCode,
              dimensionId,
              status: mappedStatus,
              ...(p.contractType ? {} : { contractType: "internal" }),
            },
          },
        );
      }
    }
  }

  const moMissingDim = await ManufacturingOrder.countDocuments({
    tenantId,
    "miscellaneous.projectId": { $exists: true, $ne: "" },
    "dims.projectId": { $exists: false },
  });

  if (apply) {
    const mos = await ManufacturingOrder.find({
      tenantId,
      "miscellaneous.projectId": { $exists: true, $ne: "" },
      "dims.projectId": { $exists: false },
    }).lean<any[]>();
    const projMap = new Map(projects.map((p) => [String(p._id), p]));
    for (const mo of mos) {
      const pid = String(mo.miscellaneous?.projectId ?? "");
      const p = projMap.get(pid);
      if (p) {
        const { dimensionCode } = await ensureProjectDimension(tenantId, p);
        await ManufacturingOrder.updateOne(
          { _id: mo._id, tenantId },
          { $set: { "dims.projectId": dimensionCode } },
        );
      }
    }
    await Organization.updateOne({ subdomain: tenantId }, { $set: { "settings.kernel.projects.enabled": true } });
  }

  const portfolio = await getProjectPortfolio(tenantId);

  return {
    tenantId,
    dryRun: !apply,
    steps: {
      pjm1_projectsBackfilled: pjm1,
      pjm2_portfolioProjects: portfolio.totals.count,
      pjm3_manufacturingOrdersTagged: moMissingDim,
      pjm_kernelEnabled: apply ? true : Boolean(org?.settings?.kernel?.projects?.enabled),
    },
  };
}

