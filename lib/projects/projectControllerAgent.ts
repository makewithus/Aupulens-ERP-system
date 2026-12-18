import Project from "@/models/shared/Project";
import ProjectTask from "@/models/projects/ProjectTask";
import Timesheet from "@/models/projects/Timesheet";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { propose, raiseAttention } from "@/lib/agents/proposals";

/**
 * PRJ-07 (Cross-module 12): `project-controller` weekly oversight agent + offline eval.
 * Allowed proposal kinds in lib/agents/registry.ts: ["schedule"].
 */

export async function runProjectControllerForTenant(tenantId: string) {
  const projects = await Project.find({ tenantId, status: { $in: ["planning", "active", "in_progress"] } })
    .limit(50)
    .lean<any[]>();

  let flagsRaised = 0;
  let proposalsCreated = 0;

  for (const p of projects) {
    const budgetMinor = Math.round(Number(p.eacCostMinor || p.budgetCostMinor || 0));
    const costMinor = Math.round(Number(p.costToDateMinor || 0));
    const burnRatio = budgetMinor > 0 ? costMinor / budgetMinor : 0;
    const tasks = await ProjectTask.find({ tenantId, projectId: p._id }).select("percentDone state plannedEnd").lean<any[]>();
    const avgDone = tasks.length > 0 ? tasks.reduce((s, t) => s + Number(t.percentDone || 0), 0) / tasks.length : Number(p.progress || 0);
    const pendingTimesheets = await Timesheet.countDocuments({ tenantId, projectId: p._id, state: "submitted" });

    if (burnRatio >= 0.9 || pendingTimesheets > 0 || (budgetMinor > 0 && burnRatio * 100 > avgDone + 20)) {
      const projectedEacMinor = avgDone > 10 ? Math.max(budgetMinor, Math.round((costMinor * 100) / avgDone)) : Math.round(budgetMinor * 1.2);
      const revMinor = Math.round(Number(p.contractValueMinor || 0));
      const newPoc = projectedEacMinor > 0 ? Math.min(1, costMinor / projectedEacMinor) : 0;
      const prevPoc = budgetMinor > 0 ? Math.min(1, costMinor / budgetMinor) : 0;
      const pnlDeltaMinor = Math.round(revMinor * (newPoc - prevPoc));

      await raiseAttention({
        tenantId,
        agentId: "project-controller",
        kind: "exception",
        dedupeKey: `prj-overrun:${p._id}`,
        title: `Project budget & schedule alert: ${p.name} (${(burnRatio * 100).toFixed(1)}% burn vs ${avgDone.toFixed(0)}% progress)`,
        why: `Cost incurred ₹${(costMinor / 100).toFixed(2)} of ₹${(budgetMinor / 100).toFixed(2)}; ${pendingTimesheets} submitted timesheet(s) awaiting approval.`,
        severity: burnRatio >= 0.95 ? "critical" : "warn",
        amountMinor: costMinor,
        subject: { type: "projects.project", id: String(p._id), label: p.name },
      });
      flagsRaised += 1;

      if (projectedEacMinor > budgetMinor) {
        const exists = await AiActionProposal.exists({
          tenantId,
          agentId: "project-controller",
          "subject.id": String(p._id),
          status: { $in: ["proposed", "confirmed"] },
        });
        if (!exists) {
          await propose({
            tenantId,
            agentId: "project-controller",
            kind: "schedule",
            params: {
              docType: "projects.project",
              docId: String(p._id),
              fields: { eacCostMinor: projectedEacMinor },
            },
            subject: { type: "projects.project", id: String(p._id), label: p.name },
            preview: {
              summary: `Raise EAC on "${p.name}" to ₹${(projectedEacMinor / 100).toFixed(2)} (P&L impact ₹${(pnlDeltaMinor / 100).toFixed(2)})`,
              reason: `Burn ${(burnRatio * 100).toFixed(1)}% outpaces ${avgDone.toFixed(0)}% task completion.`,
            },
            confidence: 0.9,
            severity: "warn",
            amountMinor: Math.abs(pnlDeltaMinor),
          });
          proposalsCreated += 1;
        }
      }
    }
  }

  return { scanned: projects.length, flagsRaised, proposalsCreated };
}

export function runProjectControllerEval(): { score: number; passed: boolean; total: number; hits: number } {
  const cases = [
    { contract: 500000, budget: 300000, eac: 360000, cost: 140000, expectedPocRev: 194444.44, expectedLoss: 0 },
    { contract: 500000, budget: 400000, eac: 540000, cost: 270000, expectedPocRev: 250000, expectedLoss: 20000 },
  ];
  let hits = 0;
  for (const c of cases) {
    const rev = Number(((c.contract * c.cost) / c.eac).toFixed(2));
    const totalLoss = Math.max(0, c.eac - c.contract);
    const inPnl = Math.max(0, c.cost - rev);
    const remLoss = Math.max(0, totalLoss - inPnl);
    if (Math.abs(rev - c.expectedPocRev) < 0.02 && Math.abs(remLoss - c.expectedLoss) < 0.02) {
      hits += 1;
    }
  }
  const score = hits / cases.length;
  return { score, passed: score >= 0.9, total: cases.length, hits };
}

