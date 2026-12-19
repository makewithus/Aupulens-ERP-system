import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import User from "@/models/auth/User";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiEvent from "@/models/ai/AiEvent";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import LeaveBalance from "@/models/hr/LeaveBalance";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Payroll from "@/models/hr/Payroll";
import Payslip from "@/models/hr/Payslip";
import SalaryStructure from "@/models/hr/SalaryStructure";
import StatutoryScheme from "@/models/hr/StatutoryScheme";
import DocumentAudit from "@/models/shared/DocumentAudit";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import ItemMaster from "@/models/shared/ItemMaster";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Bom from "@/models/manufacturing/Bom";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import Routing from "@/models/manufacturing/Routing";
import OperationReport from "@/models/manufacturing/OperationReport";
import Inspection from "@/models/manufacturing/Inspection";
import CrmAccount from "@/models/crm/Account";
import CrmContract from "@/models/crm/Contract";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmQuote from "@/models/crm/Quote";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Subscription from "@/models/sales/Subscription";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { upsertItem } from "@/lib/masters/itemService";
import { computePayslip } from "@/lib/hr/payrollEngine";
import { resolveEffectiveSchemes, seedStatutorySchemesForTenant } from "@/lib/hr/statutorySchemes";
import { runHrOpsSweepForTenant } from "@/lib/hr/hrAgents";
import { createDocument, transition } from "@/lib/kernel";
import { GET as getReviewPayslips } from "@/app/api/v2/hr/payroll-runs/[id]/payslips/route";
import { GET as getExplainPayslip } from "@/app/api/v2/hr/payslips/[id]/explain/route";
import { POST as postIssue } from "@/app/api/v2/manufacturing/orders/[id]/issue/route";
import { POST as postReportOp } from "@/app/api/v2/manufacturing/orders/[id]/report-operation/route";
import { POST as postComplete } from "@/app/api/v2/manufacturing/orders/[id]/complete/route";
import { POST as postActivateSub } from "@/app/api/v2/crm/contracts/[id]/activate-subscription/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

function buildWeekdays(year: number, monthZeroIdx: number, days: number) {
  const out: Array<{ date: Date; status: "present" }> = [];
  for (let d = 1; d <= days; d++) {
    const dt = new Date(Date.UTC(year, monthZeroIdx, d, 6, 30));
    if (dt.getUTCDay() !== 0 && dt.getUTCDay() !== 6) out.push({ date: dt, status: "present" });
  }
  return out;
}

describe.skipIf(!run)("F43 Wave 2 S1 regressions (HR #1-#5, MFG #6-#7, CRM #8-#9)", () => {
  const T = "tenant-f43-wave2";
  const TOff = "tenant-f43-mfg-off";
  const adminId = new mongoose.Types.ObjectId().toString();
  const approverId = new mongoose.Types.ObjectId().toString();
  const hrUserId = new mongoose.Types.ObjectId().toString();
  const managerUserId = new mongoose.Types.ObjectId().toString();
  const otherEmpUserId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      User.init(),
      AiActionProposal.init(),
      AiEvent.init(),
      AiWorkflowPolicy.init(),
      Attendance.init(),
      Department.init(),
      Employee.init(),
      LeaveBalance.init(),
      LeaveRequest.init(),
      Payroll.init(),
      Payslip.init(),
      SalaryStructure.init(),
      StatutoryScheme.init(),
      DocumentAudit.init(),
      Party.init(),
      PartyRole.init(),
      ItemMaster.init(),
      Location.init(),
      StockLedgerMove.init(),
      StockQuant.init(),
      ValuationLayer.init(),
      InventoryTransfer.init(),
      ManufacturingOrder.init(),
      Bom.init(),
      WorkCentre.init(),
      Routing.init(),
      OperationReport.init(),
      Inspection.init(),
      CrmAccount.init(),
      CrmContract.init(),
      CrmOpportunity.init(),
      CrmQuote.init(),
      Customer.init(),
      SaleOrder.init(),
      SalesQuotation.init(),
      Subscription.init(),
    ]);

    await Organization.create([
      {
        name: "F43 Main Co",
        subdomain: T,
        ownerUserId: adminId,
        settings: {
          ledger: { v2: { reports: true }, guardMode: "enforce" },
          kernel: { hr: { enabled: true }, inventory: { enabled: true }, manufacturing: { enabled: true }, crm: { enabled: true } },
        },
      },
      {
        name: "F43 Mfg Off Co",
        subdomain: TOff,
        ownerUserId: adminId,
        settings: { kernel: { manufacturing: { enabled: false } } },
      },
    ]);

    await User.create({
      _id: hrUserId,
      tenantId: T,
      name: "HR Owner",
      email: "hr-owner@f43.test",
      phone: "9900000000",
      password: "hashed-password",
      role: "hr",
    });

    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: inStartingChart(["manufacturing"]) });
    await ensureDefaultPostingRules();
    await seedStatutorySchemesForTenant(T, { actorId: adminId });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("HR #1-#5: no double proration, mid-year TDS > 0, payroll state guards, RBAC, and no fake-user hr-ops approval", async () => {
    const schemesKa = await resolveEffectiveSchemes(T, new Date("2026-11-30"), "KA");

    // #1: BASIC=30,000, HRA=basic*0.4 -> 2 absent days out of 30 => HRA = ₹11,200 (1120000), NOT ₹10,453.33
    const novPeriod = { month: 11, year: 2026, from: new Date("2026-11-01T00:00:00+05:30"), to: new Date("2026-11-30T23:59:59+05:30") };
    const depStruct = {
      components: [
        { code: "BASIC", kind: "earning" as const, formula: "3000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "HRA", kind: "earning" as const, formula: "basic * 0.4", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    };
    const absentAtt = buildWeekdays(2026, 10, 30).map((r) =>
      r.date.toISOString().slice(0, 10) === "2026-11-10" || r.date.toISOString().slice(0, 10) === "2026-11-11"
        ? { date: r.date, status: "absent" }
        : r,
    );
    const slip = computePayslip(
      { _id: "e1", employeeCode: "E1", workStateCode: "KA", dateOfJoining: new Date("2026-01-01") },
      depStruct,
      novPeriod,
      absentAtt,
      { tdsOverrideMinor: 0 },
      schemesKa,
    );
    expect(slip.lines.find((l) => l.code === "BASIC")?.amountMinor).toBe(2800000);
    expect(slip.lines.find((l) => l.code === "HRA")?.amountMinor).toBe(1120000);

    // #2: ₹2,00,000/month in October with no YTD inputs still deducts TDS (> 0)
    const octPeriod = { month: 10, year: 2026, from: new Date("2026-10-01T00:00:00+05:30"), to: new Date("2026-10-31T23:59:59+05:30") };
    const octStruct = {
      components: [
        { code: "BASIC", kind: "earning" as const, formula: "20000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    };
    const octSlip = computePayslip(
      { _id: "e2", employeeCode: "E2", workStateCode: "KA", dateOfJoining: new Date("2026-01-01"), taxRegime: "new" },
      octStruct,
      octPeriod,
      buildWeekdays(2026, 9, 31),
      {},
      schemesKa,
    );
    expect(octSlip.tax.projectedAnnualTaxableMinor).toBe(232500000); // ₹24L - ₹75k std ded
    expect(octSlip.tax.tdsThisMonthMinor).toBeGreaterThan(0);

    // #3 & #4: Kernel payroll blocks lock_attendance & mark_paid from approved; RBAC restricts manager/accountant
    const dept = await Department.create({ tenantId: T, name: "Tech", code: "TECH" });
    const sDoc = await SalaryStructure.create({ tenantId: T, name: "F43 Std", version: 1, components: depStruct.components });
    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "F43-E1",
      userId: otherEmpUserId,
      firstName: "Neha",
      lastName: "S",
      email: "neha@f43.test",
      phone: "9900000001",
      departmentId: dept._id,
      workStateCode: "KA",
      structureId: sDoc._id,
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
      leaveBalance: { casual: 5, sick: 5, earned: 5 },
    });
    await Attendance.insertMany(buildWeekdays(2026, 10, 30).map((a) => ({ tenantId: T, employeeId: emp._id, date: a.date, status: "present" })));

    const { doc: runDoc } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: { payrollCode: "PAY-F43-NOV", kernelMode: true, departmentId: dept._id, payrollPeriod: { month: 11, year: 2026, startDate: novPeriod.from, endDate: novPeriod.to } },
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    await expect(
      transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_attendance", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-leg-lock" }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION", status: 409, details: { subCode: "KERNEL_MODE_REQUIRED" } });

    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_inputs", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-lock" });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "compute", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-comp" });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "approve", actor: { kind: "user", id: approverId, role: "admin" }, idempotencyKey: "f43-app" });

    await expect(
      transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "mark_paid", actor: { kind: "user", id: approverId, role: "admin" }, idempotencyKey: "f43-skip-fin" }),
    ).rejects.toMatchObject({ status: 409 });

    const ps: any = await Payslip.findOne({ tenantId: T, runId: runDoc._id }).lean();
    for (const r of ["manager", "accountant", "auditor"]) {
      vi.mocked(auth).mockResolvedValue({ user: { id: managerUserId, tenantId: T, role: r } } as any);
      expect((await getReviewPayslips(new NextRequest(`http://localhost/api/v2/hr/payroll-runs/${runDoc._id}/payslips`), { params: Promise.resolve({ id: String(runDoc._id) }) })).status).toBe(403);
      expect((await getExplainPayslip(new NextRequest(`http://localhost/api/v2/hr/payslips/${ps._id}/explain`), { params: Promise.resolve({ id: String(ps._id) }) })).status).toBe(403);
    }
    vi.mocked(auth).mockResolvedValue({ user: { id: hrUserId, tenantId: T, role: "hr" } } as any);
    expect((await getReviewPayslips(new NextRequest(`http://localhost/api/v2/hr/payroll-runs/${runDoc._id}/payslips`), { params: Promise.resolve({ id: String(runDoc._id) }) })).status).toBe(200);

    // #5: hr-ops execute without owner stays pending (no fake user); with real owner uses owner._id & agent audit
    await AiWorkflowPolicy.create({ tenantId: T, workflowId: "hr-ops", maxAutonomyLevel: "execute", killSwitchEnabled: true, enabled: true });
    await LeaveBalance.create({ tenantId: T, employeeId: emp._id, leaveType: "casual", year: 2026, accrued: 10, used: 0 });
    const lv = await LeaveRequest.create({
      tenantId: T,
      employeeId: emp._id,
      leaveType: "casual",
      startDate: new Date("2026-12-10"),
      endDate: new Date("2026-12-11"),
      totalDays: 2,
      reason: "Trip",
      status: "pending",
    });
    const noOwnerOut = await runHrOpsSweepForTenant(T);
    expect(noOwnerOut.leaveAutoApproved).toBe(0);
    expect(noOwnerOut.leaveProposalsCreated).toBe(1);
    expect((await LeaveRequest.findById(lv._id).lean<any>()).status).toBe("pending");

    await AiActionProposal.deleteMany({ tenantId: T, agentId: "hr-ops" });
    await AiWorkflowPolicy.create({
      tenantId: T,
      workflowId: "hr-ops:hr.leave_approve:schedule",
      accountableOwnerId: hrUserId,
      enabled: true,
    });
    const withOwnerOut = await runHrOpsSweepForTenant(T);
    expect(withOwnerOut.leaveAutoApproved).toBe(1);
    expect((await LeaveRequest.findById(lv._id).lean<any>()).status).toBe("approved");
    const aud = await DocumentAudit.findOne({ tenantId: T, docType: "hr.leave", docId: lv._id }).lean<any>();
    expect(aud?.actor?.kind).toBe("agent");
    expect(String(aud?.actor?.id)).toBe(hrUserId);
  }, 60_000);

  it("MFG #6-#7: flag/state/WIP guards and MO close scopes production StockQuant strictly to that order", async () => {
    // Flag-off tenant rejected with 403 MODULE_DISABLED
    const offMo = await ManufacturingOrder.create({
      tenantId: TOff,
      kernelMode: true,
      productionStatus: "released",
      header: { name: "MO-OFF-1", productId: new mongoose.Types.ObjectId(), quantity: 10, responsibleId: adminId, scheduledDate: new Date() },
    });
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: TOff, role: "admin" } } as any);
    const offRes = await postIssue(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${offMo._id}/issue`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: String(offMo._id) }) },
    );
    expect(offRes.status).toBe(403);
    expect((await offRes.json()).code).toBe("MODULE_DISABLED");

    // Enabled tenant: draft/confirmed rejected with 409 INVALID_STATE; empty released complete rejected with 422 NO_WIP_TO_COMPLETE
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const rmAcc: any = await Account.findOne({ tenantId: T, code: "114210" }).lean();
    const fgAcc: any = await Account.findOne({ tenantId: T, code: "114230" }).lean();
    const { party: vendor } = await upsertPartyWithRole({ tenantId: T, legalName: "F43 Raw Supplier", role: "vendor", actorUserId: adminId, enrichFromGsp: false, createProposalOnFuzzy: false });
    const { item: rm } = await upsertItem({ tenantId: T, code: "F43-RM", name: "Raw Blank", kind: "stock", valuation: "fifo", standardCostMinor: 10000, accounts: { inventory: rmAcc._id } });
    const { item: fg } = await upsertItem({ tenantId: T, code: "F43-FG", name: "Finished Widget", kind: "stock", valuation: "fifo", standardCostMinor: 20000, accounts: { inventory: fgAcc._id } });

    const { doc: rec } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      data: { operation: "receipt", partyId: vendor._id, scheduledAt: new Date("2026-11-05"), lines: [{ itemId: rm._id, qtyDemand: 50, qtyDone: 50, unitCostMinor: 10000 }] },
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    await transition({ tenantId: T, docType: "inventory.transfer", docId: String(rec._id), action: "validate", payload: { doneAt: "2026-11-05" }, actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-rm-rec" });

    const { doc: moA } = await createDocument({ tenantId: T, docType: "mfg.production_order", data: { header: { productId: fg._id, quantity: 10, responsibleId: adminId, scheduledDate: new Date("2026-11-10") } }, actor: { kind: "user", id: adminId, role: "admin" } });
    const { doc: moB } = await createDocument({ tenantId: T, docType: "mfg.production_order", data: { header: { productId: fg._id, quantity: 5, responsibleId: adminId, scheduledDate: new Date("2026-11-10") } }, actor: { kind: "user", id: adminId, role: "admin" } });

    const draftIss = await postIssue(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/issue`, { method: "POST", body: JSON.stringify({ lines: [{ productId: String(rm._id), qty: 10 }] }) }),
      { params: Promise.resolve({ id: String(moA._id) }) },
    );
    expect(draftIss.status).toBe(409);

    const draftOp = await postReportOp(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/report-operation`, { method: "POST", body: JSON.stringify({ operationSeq: 10, workCentreId: new mongoose.Types.ObjectId().toString(), goodQty: 1 }) }),
      { params: Promise.resolve({ id: String(moA._id) }) },
    );
    expect(draftOp.status).toBe(409);

    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(moA._id), action: "confirm", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-moa-c" });
    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(moA._id), action: "release", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-moa-r" });
    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(moB._id), action: "confirm", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-mob-c" });
    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(moB._id), action: "release", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-mob-r" });

    const emptyComp = await postComplete(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/complete`, { method: "POST", body: JSON.stringify({ completedQty: 10 }) }),
      { params: Promise.resolve({ id: String(moA._id) }) },
    );
    expect(emptyComp.status).toBe(422);
    expect((await emptyComp.json()).code).toBe("NO_WIP_TO_COMPLETE");

    // #7: Issue 10 to MO A and 5 to MO B, close MO A -> MO B's 5 units remain in production location!
    expect((await postIssue(new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/issue`, { method: "POST", body: JSON.stringify({ lines: [{ productId: String(rm._id), qty: 10 }], occurredAt: "2026-11-10" }) }), { params: Promise.resolve({ id: String(moA._id) }) })).status).toBe(200);
    expect((await postIssue(new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moB._id}/issue`, { method: "POST", body: JSON.stringify({ lines: [{ productId: String(rm._id), qty: 5 }], occurredAt: "2026-11-10" }) }), { params: Promise.resolve({ id: String(moB._id) }) })).status).toBe(200);

    const compA = await postComplete(new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/complete`, { method: "POST", body: JSON.stringify({ completedQty: 10, closeOrder: true, occurredAt: "2026-11-11" }) }), { params: Promise.resolve({ id: String(moA._id) }) });
    expect(compA.status).toBe(200);

    const prodLoc: any = await Location.findOne({ tenantId: T, kind: "production" }).lean();
    const prodQuant: any = await StockQuant.findOne({ tenantId: T, itemId: rm._id, locationId: prodLoc._id }).lean();
    expect(prodQuant.onHand).toBe(5);

    const closedIss = await postIssue(new NextRequest(`http://localhost/api/v2/manufacturing/orders/${moA._id}/issue`, { method: "POST", body: JSON.stringify({ lines: [{ productId: String(rm._id), qty: 1 }] }) }), { params: Promise.resolve({ id: String(moA._id) }) });
    expect(closedIss.status).toBe(409);
  }, 60_000);

  it("CRM #8-#9: opportunity stage/win quote+SO gate and contract periodic billing + status guard + 18% GST", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const { party } = await upsertPartyWithRole({ tenantId: T, legalName: "F43 CRM Buyer", role: "customer", actorUserId: adminId, enrichFromGsp: false, createProposalOnFuzzy: false });
    const acc = await CrmAccount.create({ tenantId: T, partyId: party._id, company_name: "F43 CRM Buyer", owner_id: new mongoose.Types.ObjectId(adminId), createdBy: new mongoose.Types.ObjectId(adminId) });

    const { doc: opp } = await createDocument({
      tenantId: T,
      docType: "crm.opportunity",
      data: { deal_name: "F43 Deal", account_id: acc._id, partyId: party._id, owner_id: new mongoose.Types.ObjectId(adminId), createdBy: new mongoose.Types.ObjectId(adminId), amount: 120000 },
      actor: { kind: "user", id: adminId, role: "admin" },
    });

    await expect(
      transition({ tenantId: T, docType: "crm.opportunity", docId: String(opp._id), action: "advance_stage", payload: { toStage: "Closed Won" }, actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-adv-won" }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED", status: 422, details: { subCode: "USE_WIN_OR_LOSE_ACTION" } });
    await expect(
      transition({ tenantId: T, docType: "crm.opportunity", docId: String(opp._id), action: "advance_stage", payload: { toStage: "Fake Stage" }, actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-adv-bad" }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED", status: 422, details: { subCode: "INVALID_STAGE" } });
    await expect(
      transition({ tenantId: T, docType: "crm.opportunity", docId: String(opp._id), action: "win", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-win-noq" }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED", status: 422, details: { subCode: "ACCEPTED_QUOTE_REQUIRED" } });

    const sq = await SalesQuotation.create({
      tenantId: T,
      quoteNumber: "Q-F43-1",
      partyId: party._id,
      opportunityId: opp._id,
      quoteDate: new Date("2026-11-01"),
      lineItems: [{ name: "Annual License", qty: 1, unitPrice: 120000, discount: 0, discountMode: "percent", taxRate: 18, lineTotal: 120000 }],
      taxableAmount: 120000,
      totalDiscount: 0,
      totalAmount: 141600,
      status: "accepted",
      createdBy: new mongoose.Types.ObjectId(adminId),
    } as any);

    await transition({ tenantId: T, docType: "crm.opportunity", docId: String(opp._id), action: "win", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "f43-win-ok" });
    const updatedSq: any = await SalesQuotation.findById(sq._id).lean();
    expect(updatedSq.status).toBe("converted");
    expect(updatedSq.saleOrderId).toBeTruthy();
    expect(await SaleOrder.exists({ _id: updatedSq.saleOrderId, tenantId: T })).toBeTruthy();
    expect(await PartyRole.exists({ tenantId: T, partyId: party._id, role: "customer" })).toBeTruthy();
    expect(await AiEvent.exists({ tenantId: T, stream: "business", eventKey: "crm.opportunity.won" })).toBeTruthy();

    // #9: Draft / Expired rejected; Active 12-month ₹1,20,000 Monthly contract bills ₹10,000 + ₹1,800 GST = ₹11,800/month
    for (const badStatus of ["Draft", "Expired", "Cancelled"]) {
      const badCtr = await CrmContract.create({
        tenantId: T,
        account_id: acc._id,
        partyId: party._id,
        owner_id: new mongoose.Types.ObjectId(adminId),
        contract_number: `CTR-BAD-${badStatus}`,
        status: badStatus,
        start_date: new Date("2026-01-01"),
        end_date: new Date("2026-12-31"),
        contract_value: 120000,
        billing_frequency: "Monthly",
        createdBy: new mongoose.Types.ObjectId(adminId),
      });
      const r = await postActivateSub(new NextRequest(`http://localhost/api/v2/crm/contracts/${badCtr._id}/activate-subscription`, { method: "POST" }), { params: Promise.resolve({ id: String(badCtr._id) }) });
      expect(r.status).toBe(409);
    }

    const activeCtr = await CrmContract.create({
      tenantId: T,
      account_id: acc._id,
      partyId: party._id,
      owner_id: new mongoose.Types.ObjectId(adminId),
      contract_number: "CTR-F43-MO",
      status: "Active",
      start_date: new Date("2026-01-01"),
      end_date: new Date("2026-12-31"),
      contract_value: 120000,
      billing_frequency: "Monthly",
      createdBy: new mongoose.Types.ObjectId(adminId),
    });
    const okRes = await postActivateSub(new NextRequest(`http://localhost/api/v2/crm/contracts/${activeCtr._id}/activate-subscription`, { method: "POST" }), { params: Promise.resolve({ id: String(activeCtr._id) }) });
    expect(okRes.status).toBe(200);
    const subJson = (await okRes.json()).subscription;
    expect(subJson.subTotal).toBe(10000);
    expect(subJson.taxAmount).toBe(1800);
    expect(subJson.totalAmount).toBe(11800);
  }, 60_000);
});

