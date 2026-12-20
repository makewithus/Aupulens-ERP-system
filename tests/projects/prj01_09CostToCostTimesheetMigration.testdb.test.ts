import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Dimension from "@/models/finance/Dimension";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import Employee from "@/models/hr/Employee";
import Payslip from "@/models/hr/Payslip";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Project from "@/models/shared/Project";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ProjectMilestone from "@/models/projects/ProjectMilestone";
import ProjectSnapshot from "@/models/projects/ProjectSnapshot";
import ProjectTask from "@/models/projects/ProjectTask";
import Timesheet from "@/models/projects/Timesheet";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiEvent from "@/models/ai/AiEvent";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { createDocument } from "@/lib/kernel";
import { issueMaterialCostToProject } from "@/lib/projects/projectsKernel";
import { runProjectControllerForTenant } from "@/lib/projects/projectControllerAgent";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { GET as getPortfolio } from "@/app/api/v2/projects/portfolio/route";
import { POST as postTimesheet } from "@/app/api/v2/projects/timesheets/route";
import { POST as approveTimesheet } from "@/app/api/v2/projects/timesheets/[id]/approve/route";
import { POST as billMilestone } from "@/app/api/v2/projects/milestones/[id]/bill/route";
import { POST as postRecognise } from "@/app/api/v2/projects/recognise/route";
import { GET as getPrjMigration, POST as postPrjMigration } from "@/app/api/v2/projects/migration/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("Stage 7 PRJ-01..09: GT-PRJ-1 Cost-to-Cost POC, GT-PRJ-2 Onerous Loss, Timesheets, Milestone Billing & PJM1..3", () => {
  const T = "tenant-prj01-09";
  const adminId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      Dimension.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      Employee.init(),
      Payslip.init(),
      ManufacturingOrder.init(),
      Project.init(),
      Party.init(),
      PartyRole.init(),
      Customer.init(),
      SalesInvoice.init(),
      ProjectMilestone.init(),
      ProjectSnapshot.init(),
      ProjectTask.init(),
      Timesheet.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiEvent.init(),
    ]);
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      Dimension.deleteMany({ tenantId: T }),
      JournalEntry.collection.deleteMany({ tenantId: T }),
      JournalLine.collection.deleteMany({ tenantId: T }),
      LedgerBalance.deleteMany({ tenantId: T }),
      Employee.deleteMany({ tenantId: T }),
      Payslip.deleteMany({ tenantId: T }),
      ManufacturingOrder.deleteMany({ tenantId: T }),
      Project.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
      ProjectMilestone.deleteMany({ tenantId: T }),
      ProjectSnapshot.deleteMany({ tenantId: T }),
      ProjectTask.deleteMany({ tenantId: T }),
      Timesheet.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
    ]);

    await Organization.create({
      name: "Projects Kernel Tenant",
      subdomain: T,
      ownerUserId: new mongoose.Types.ObjectId(adminId),
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { projects: { enabled: false } },
      },
    } as any);

    await applyStartingChart({
      tenantId: T,
      createdBy: adminId,
      rows: inStartingChart(["trading", "manufacturing"]),
    });
    await ensureDefaultPostingRules(null);
  });

  afterAll(async () => {
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      Dimension.deleteMany({ tenantId: T }),
      JournalEntry.collection.deleteMany({ tenantId: T }),
      JournalLine.collection.deleteMany({ tenantId: T }),
      LedgerBalance.deleteMany({ tenantId: T }),
      Employee.deleteMany({ tenantId: T }),
      Payslip.deleteMany({ tenantId: T }),
      ManufacturingOrder.deleteMany({ tenantId: T }),
      Project.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
      ProjectMilestone.deleteMany({ tenantId: T }),
      ProjectSnapshot.deleteMany({ tenantId: T }),
      ProjectTask.deleteMany({ tenantId: T }),
      Timesheet.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
    ]);
  });

  it("PRJ-01..06: exact GT-PRJ-1 cost-to-cost POC (46.67% -> ₹83,333.33 unbilled), EAC reversal (-₹38,888.89), close & enforce GL invariants", async () => {
    (auth as any).mockResolvedValue({ user: { id: adminId, name: "Project Controller", role: "admin", tenantId: T } });
    const actor = { kind: "user" as const, id: adminId, name: "Project Controller", role: "admin" };

    const { party: clientParty } = await upsertPartyWithRole({
      tenantId: T,
      legalName: "Apex Infrastructure Pvt Ltd",
      role: "customer",
      actorUserId: adminId,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });

    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "EMP-PRJ-1",
      firstName: "Aarav",
      lastName: "Engineer",
      email: "aarav@example.test",
      phone: "9876543210",
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
      status: "active",
      salary: { basic: 176000 }, // 176,000 / (22 * 8) = ₹1,000/hr exact
    } as any);

    const { doc: prj } = await createDocument({
      tenantId: T,
      docType: "projects.project",
      data: {
        name: "ERP Implementation",
        projectCode: "PRJ-ERP-01",
        contractType: "fixed_fee",
        customerPartyId: clientParty._id,
        contractValueMinor: 50_000_000, // ₹5,00,000
        budgetCostMinor: 30_000_000, // ₹3,00,000
        eacCostMinor: 30_000_000,
        recognitionMethod: "cost_to_cost",
        status: "active",
      },
      actor,
    });
    expect(prj.dimensionCode).toBe("PRJ-ERP-01");
    expect(await Dimension.exists({ tenantId: T, kind: "project", code: "PRJ-ERP-01" })).toBeTruthy();

    const { doc: task } = await createDocument({
      tenantId: T,
      docType: "projects.task",
      data: { projectId: prj._id, title: "Core rollout", plannedHours: 100, percentDone: 40 },
      actor,
    });

    // Enable projects flag before exercising PRJ-01..06 routes (flag-off 403 is pinned in f45Wave3Blockers).
    await Organization.updateOne(
      { subdomain: T },
      { $set: { "settings.kernel.projects.enabled": true } },
    );

    // Step 1: 100 approved hours @ ₹1,000/hr = ₹1,00,000 (10,000,000 minor)
    const tsRes = await postTimesheet(
      new NextRequest("http://localhost/api/v2/projects/timesheets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          employeeId: String(emp._id),
          projectId: String(prj._id),
          taskId: String(task._id),
          weekStart: "2026-12-07",
          submit: true,
          entries: [{ workDate: "2026-12-07", hours: 100, billable: true }],
        }),
      }),
    );
    expect(tsRes.status).toBe(201);
    const tsJson = await tsRes.json();
    expect(tsJson.timesheet.costRateMinor).toBe(100_000);
    expect(tsJson.timesheet.totalCostMinor).toBe(10_000_000);

    const appTsRes = await approveTimesheet(
      new NextRequest(`http://localhost/api/v2/projects/timesheets/${tsJson.timesheet._id}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date: "2026-12-10" }),
      }),
      { params: Promise.resolve({ id: String(tsJson.timesheet._id) }) },
    );
    expect(appTsRes.status, JSON.stringify(await appTsRes.clone().json())).toBe(200);

    // Step 2: ₹40,000 material issued to project (4,000,000 minor)
    const matRes = await issueMaterialCostToProject({
      tenantId: T,
      projectId: String(prj._id),
      amountMinor: 4_000_000,
      date: "2026-12-12",
      actor,
    });
    expect(matRes.dimensionCode).toBe("PRJ-ERP-01");

    // Step 3: Milestone 1 (30% = ₹1,50,000 + 18% GST = ₹1,77,000) accepted & billed
    const { doc: ms1 } = await createDocument({
      tenantId: T,
      docType: "projects.milestone",
      data: { projectId: prj._id, title: "Milestone 1", sequence: 1, percentWeight: 30, amountMinor: 15_000_000, taxRate: 18 },
      actor,
    });
    const billRes = await billMilestone(
      new NextRequest(`http://localhost/api/v2/projects/milestones/${ms1._id}/bill`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date: "2026-12-15" }),
      }),
      { params: Promise.resolve({ id: String(ms1._id) }) },
    );
    expect(billRes.status, JSON.stringify(await billRes.clone().json())).toBe(200);

    // Step 4: Month-end POC recognition: 140k / 300k = 46.67% -> earned ₹2,33,333.33, delta Unbilled ₹83,333.33, Margin ₹93,333.33
    const recRes = await postRecognise(
      new NextRequest("http://localhost/api/v2/projects/recognise", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: String(prj._id), periodKey: "2026-12", asOf: "2026-12-31" }),
      }),
    );
    const recJson = await recRes.json();
    expect(recRes.status, JSON.stringify(recJson)).toBe(200);
    expect(recJson.snapshot.pocPercent).toBe(46.67);
    expect(recJson.snapshot.earnedRevenueMinor).toBe(23_333_333);
    expect(recJson.snapshot.deltaRecognisedMinor).toBe(8_333_333);
    expect(recJson.snapshot.contractAssetMinor).toBe(8_333_333);
    expect(recJson.snapshot.marginToDateMinor).toBe(9_333_333);

    // Verify real proj.budget_burn chart metric now computes actual burn (14,000,000 / 30,000,000 = 46.67%)
    const [burnSeries] = await computeSeries(T, [
      { metric: "proj.budget_burn", from: "2026-12-01", to: "2026-12-31", grain: "month", compare: "none" },
    ]);
    expect(burnSeries.buckets[0].value).toBe(46.67);

    // Step 5: Raise EAC to ₹3,60,000 -> next recognition uses 38.89% & reverses ₹38,888.89
    await Project.updateOne({ _id: prj._id }, { $set: { eacCostMinor: 36_000_000 } });
    const revRes = await postRecognise(
      new NextRequest("http://localhost/api/v2/projects/recognise", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: String(prj._id), periodKey: "2026-12-R", asOf: "2026-12-31" }),
      }),
    );
    const revJson = await revRes.json();
    expect(revJson.snapshot.pocPercent).toBe(38.89);
    expect(revJson.snapshot.earnedRevenueMinor).toBe(19_444_444);
    expect(revJson.snapshot.deltaRecognisedMinor).toBe(-3_888_889);
    expect(revJson.snapshot.contractAssetMinor).toBe(4_444_444);

    // Close project clears residual unbilled asset
    const closeRes = await postRecognise(
      new NextRequest("http://localhost/api/v2/projects/recognise", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: String(prj._id), action: "close", asOf: "2026-12-31" }),
      }),
    );
    const closeJson = await closeRes.json();
    expect(closeJson.project.status).toBe("completed");
    expect(closeJson.project.unbilledRevenueMinor).toBe(0);

    // Strict enforce ledger invariants pass
    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  });

  it("PRJ-07..09: GT-PRJ-2 onerous contract provision, project-controller + eval, real portfolio & PJM1..3", async () => {
    (auth as any).mockResolvedValue({ user: { id: adminId, name: "Project Controller", role: "admin", tenantId: T } });
    const actor = { kind: "user" as const, id: adminId, name: "Project Controller", role: "admin" };

    // GT-PRJ-2: Contract ₹5,00,000, EAC ₹5,40,000, cost to date ₹2,70,000 (50%) -> remaining expected loss provision ₹20,000
    const { doc: lossPrj } = await createDocument({
      tenantId: T,
      docType: "projects.project",
      data: {
        name: "Onerous Retrofit",
        projectCode: "PRJ-LOSS-02",
        contractType: "fixed_fee",
        contractValueMinor: 50_000_000,
        budgetCostMinor: 40_000_000,
        eacCostMinor: 54_000_000,
        costToDateMinor: 27_000_000,
        recognitionMethod: "cost_to_cost",
        status: "active",
      },
      actor,
    });
    const lossRes = await postRecognise(
      new NextRequest("http://localhost/api/v2/projects/recognise", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: String(lossPrj._id), periodKey: "2026-12", asOf: "2026-12-31" }),
      }),
    );
    const lossJson = await lossRes.json();
    expect(lossRes.status, JSON.stringify(lossJson)).toBe(200);
    expect(lossJson.snapshot.earnedRevenueMinor).toBe(25_000_000);
    expect(lossJson.snapshot.onerousLossTotalMinor).toBe(4_000_000);
    expect(lossJson.snapshot.onerousLossDeltaMinor).toBe(2_000_000); // ₹20,000 remaining provision

    const port = await (await getPortfolio(new NextRequest("http://localhost/api/v2/projects/portfolio"))).json();
    expect(port.portfolio.totals.losingCount).toBeGreaterThanOrEqual(1);

    const ctrl = await runProjectControllerForTenant(T);
    expect(ctrl.flagsRaised).toBeGreaterThanOrEqual(1);

    const evalRes = await runMockedFinanceEvalSuites(["EVAL-project-controller"]);
    expect(evalRes["EVAL-project-controller"].passed).toBe(true);
    expect(evalRes["EVAL-project-controller"].score).toBe(1);

    // PJM1..PJM3 migration: legacy Project & ManufacturingOrder get backfilled cleanly
    const legacyPrj = await Project.create({ tenantId: T, name: "Legacy Internal R&D", status: "planning", progress: 10, members: [] });
    await ManufacturingOrder.create({
      tenantId: T,
      miscellaneous: { projectId: String(legacyPrj._id) },
      header: { name: "MO-PRJ-99", productId: new mongoose.Types.ObjectId(), quantity: 1, responsibleId: new mongoose.Types.ObjectId(adminId) },
    });

    const dry = await (await getPrjMigration(new NextRequest("http://localhost/api/v2/projects/migration"))).json();
    expect(dry.report.dryRun).toBe(true);
    expect(dry.report.steps.pjm1_projectsBackfilled).toBeGreaterThanOrEqual(1);
    expect(dry.report.steps.pjm3_manufacturingOrdersTagged).toBe(1);

    const applied = await (
      await postPrjMigration(
        new NextRequest("http://localhost/api/v2/projects/migration", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).json();
    expect(applied.report.steps.pjm_kernelEnabled).toBe(true);
    const updatedLegacy = await Project.findById(legacyPrj._id).lean<any>();
    expect(updatedLegacy.contractType).toBe("internal");
    expect(updatedLegacy.dimensionCode).toBeTruthy();
    const updatedMo = await ManufacturingOrder.findOne({ tenantId: T, "header.name": "MO-PRJ-99" }).lean<any>();
    expect(updatedMo.dims?.projectId).toBe(updatedLegacy.dimensionCode);
  });
});

