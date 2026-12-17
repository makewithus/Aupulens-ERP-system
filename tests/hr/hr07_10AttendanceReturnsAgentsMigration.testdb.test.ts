import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import OrgUnit from "@/models/admin/OrgUnit";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Dimension from "@/models/finance/Dimension";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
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
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { createDocument, transition } from "@/lib/kernel";
import { tokenizeEmployeeBank, encryptEmployeeIds } from "@/lib/hr/employeePrivacy";
import { seedStatutorySchemesForTenant } from "@/lib/hr/statutorySchemes";
import { runPayrollCheckerForRun, runHrOpsSweepForTenant } from "@/lib/hr/hrAgents";
import { decideProposal } from "@/lib/agents/proposals";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { POST as postPunchImport, PATCH as patchRegularise } from "@/app/api/v2/hr/attendance/import/route";
import { GET as getLeaveBalances, POST as postLeaveBalanceAction } from "@/app/api/v2/hr/leave/balances/route";
import { GET as getBankFile } from "@/app/api/v2/hr/payroll-runs/[id]/bank-file/route";
import { GET as getStatutoryReturn, POST as postStatutoryRemit } from "@/app/api/v2/hr/statutory/[type]/route";
import { POST as postHrMigration } from "@/app/api/v2/hr/migration/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

function buildNovWeekdays2026(): Array<{ date: Date; status: "present" }> {
  const out: Array<{ date: Date; status: "present" }> = [];
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.UTC(2026, 10, d, 6, 30));
    if (dt.getUTCDay() !== 0 && dt.getUTCDay() !== 6) out.push({ date: dt, status: "present" });
  }
  return out;
}

describe.skipIf(!run)("Stage 7 HR-07..10: punches, leave balances, NEFT/ECR returns, HR agents & HM1..HM5 migration", () => {
  const T = "tenant-hr07-10";
  const adminId = new mongoose.Types.ObjectId().toString();
  const approverId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      OrgUnit.init(),
      Account.init(),
      AccountRole.init(),
      Dimension.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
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
    ]);

    await Organization.create({
      name: "HR Stage7 Wave2 Co",
      subdomain: T,
      ownerUserId: adminId,
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { hr: { enabled: false } },
      },
    });
    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: inStartingChart() });
    await ensureDefaultPostingRules();
    await seedStatutorySchemesForTenant(T, { actorId: adminId });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("HR-07: idempotent punch import, locked-day regularisation guard & LeaveBalance accrue/deduct/restore", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "hr" } } as any);
    const dept = await Department.create({ tenantId: T, name: "Engineering", code: "ENG" });
    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "HR7-E1",
      firstName: "Rohan",
      lastName: "K",
      email: "rohan@hr07.test",
      phone: "9811111111",
      departmentId: dept._id,
      dateOfJoining: new Date("2025-04-01"),
      lifecycleStatus: "active",
      leaveBalance: { casual: 0, sick: 0, earned: 0 },
    });

    const punches = [
      { deviceId: "BIO-1", employeeCode: "HR7-E1", punchedAt: "2026-11-10T09:00:00+05:30" },
      { deviceId: "BIO-1", employeeCode: "HR7-E1", punchedAt: "2026-11-10T18:30:00+05:30" },
    ];
    const r1 = await (await postPunchImport(new NextRequest("http://localhost/api/v2/hr/attendance/import", { method: "POST", body: JSON.stringify({ punches }) }))).json();
    expect(r1.imported).toBe(2);
    expect(r1.duplicatesSkipped).toBe(0);

    // Replay same punches -> idempotent 0 imported
    const r2 = await (await postPunchImport(new NextRequest("http://localhost/api/v2/hr/attendance/import", { method: "POST", body: JSON.stringify({ punches }) }))).json();
    expect(r2.imported).toBe(0);
    expect(r2.duplicatesSkipped).toBe(2);

    const attDoc: any = await Attendance.findOne({ tenantId: T, employeeId: emp._id }).lean();
    expect(attDoc.hoursWorked).toBe(9.5);
    expect(attDoc.overtime).toBe(1.5);

    // Lock the attendance day and confirm regularisation returns 409 ATTENDANCE_LOCKED
    await Attendance.updateOne({ _id: attDoc._id }, { $set: { isLocked: true } });
    const lockRes = await patchRegularise(
      new NextRequest("http://localhost/api/v2/hr/attendance/import", {
        method: "PATCH",
        body: JSON.stringify({ employeeId: String(emp._id), date: "2026-11-10", status: "absent" }),
      }),
    );
    expect(lockRes.status).toBe(409);

    // LeaveBalance accrual + approve + cancel restoration
    await postLeaveBalanceAction(
      new NextRequest("http://localhost/api/v2/hr/leave/balances", {
        method: "POST",
        body: JSON.stringify({
          action: "accrue",
          year: 2026,
          accruals: [{ employeeId: String(emp._id), leaveType: "casual", accruedDelta: 5 }],
        }),
      }),
    );

    const lr = await LeaveRequest.create({
      tenantId: T,
      employeeId: emp._id,
      leaveType: "casual",
      startDate: new Date("2026-11-18"),
      endDate: new Date("2026-11-19"),
      totalDays: 2,
      reason: "Family function",
      status: "pending",
    });

    await postLeaveBalanceAction(
      new NextRequest("http://localhost/api/v2/hr/leave/balances", {
        method: "POST",
        body: JSON.stringify({ action: "decide_leave", leaveRequestId: String(lr._id), decision: "approve" }),
      }),
    );
    const balAfterApprove = await (await getLeaveBalances(new NextRequest(`http://localhost/api/v2/hr/leave/balances?year=2026&employeeId=${emp._id}`))).json();
    expect(balAfterApprove.balances[0].available).toBe(3);

    await postLeaveBalanceAction(
      new NextRequest("http://localhost/api/v2/hr/leave/balances", {
        method: "POST",
        body: JSON.stringify({ action: "decide_leave", leaveRequestId: String(lr._id), decision: "cancel" }),
      }),
    );
    const balAfterCancel = await (await getLeaveBalances(new NextRequest(`http://localhost/api/v2/hr/leave/balances?year=2026&employeeId=${emp._id}`))).json();
    expect(balAfterCancel.balances[0].available).toBe(5);
  });

  it("HR-08..10: HM1..HM5 migration, bank NEFT export, EPF ECR / ESI / PT / TDS returns, payroll-checker & hr-ops", async () => {
    const opsDept = await Department.create({ tenantId: T, name: "Operations", code: "OPS" });
    const legacyEmp = await Employee.create({
      tenantId: T,
      employeeCode: "HR8-E1",
      firstName: "Meera",
      lastName: "Joshi",
      email: "meera@hr08.test",
      phone: "9822222222",
      departmentId: opsDept._id,
      workStateCode: "KA",
      taxRegime: "new",
      dateOfJoining: new Date("2025-01-01"),
      lifecycleStatus: "active",
      ids: encryptEmployeeIds({ pan: "XYZDE9876K", uan: "100999888777", esicIp: "3199988877" }),
      salary: { basic: 30000, hra: 12000, da: 0, specialAllowance: 8000, grossSalary: 50000, deductions: { pf: 0, esi: 0, professionalTax: 0, tds: 0, otherDeductions: 0 }, netSalary: 50000, currency: "INR" },
      bankDetails: { bankName: "HDFC", accountNumber: "50100099887766", ifscCode: "HDFC0001234", accountHolderName: "Meera Joshi" },
      leaveBalance: { casual: 6, sick: 4, earned: 10 },
    });

    const dupEmp = await Employee.create({
      tenantId: T,
      employeeCode: "HR8-E2",
      firstName: "Vikram",
      lastName: "R",
      email: "vikram@hr08.test",
      phone: "9833333333",
      departmentId: opsDept._id,
      workStateCode: "KA",
      taxRegime: "new",
      dateOfJoining: new Date("2025-01-01"),
      lifecycleStatus: "active",
      ids: encryptEmployeeIds({ pan: "PQRST1111A", uan: "100111222333" }),
      salary: { basic: 12000, hra: 4000, da: 0, specialAllowance: 2000, grossSalary: 18000, deductions: { pf: 0, esi: 0, professionalTax: 0, tds: 0, otherDeductions: 0 }, netSalary: 18000, currency: "INR" },
      bank: tokenizeEmployeeBank(T, "50100099887766", "HDFC0001234"), // Intentional duplicate hash for payroll-checker test!
      leaveBalance: { casual: 6, sick: 4, earned: 10 },
    });

    // HR-10: Run HM1..HM5 apply migration (switches kernel.hr.enabled = true, links Party, tokenizes bank, syncs OrgUnit + Dimension)
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const migRes = await (
      await postHrMigration(
        new NextRequest("http://localhost/api/v2/hr/migration", {
          method: "POST",
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).json();
    expect(migRes.report.dryRun).toBe(false);
    expect(migRes.report.steps.kernelEnabled).toBe(true);
    expect(migRes.report.steps.hm1_bankAccountsTokenized).toBe(1);
    expect(migRes.report.steps.hm5_departmentsSynced).toBeGreaterThanOrEqual(2);
    expect(migRes.report.steps.hm2_maxNetDiffMinor).toBe(0);

    const refreshedLegacy: any = await Employee.findById(legacyEmp._id).lean();
    expect(refreshedLegacy.partyId).toBeTruthy();
    expect(refreshedLegacy.bank?.accountTokenRef).toMatch(/^vault:\/\/hr\/bank\//);

    // Seed attendance and run kernel payroll
    const att = buildNovWeekdays2026();
    await Attendance.insertMany([
      ...att.map((a) => ({ tenantId: T, employeeId: legacyEmp._id, date: a.date, status: "present" })),
      ...att.map((a) => ({ tenantId: T, employeeId: dupEmp._id, date: a.date, status: "present" })),
    ]);

    const periodNov = { month: 11, year: 2026, startDate: new Date("2026-11-01T00:00:00+05:30"), endDate: new Date("2026-11-30T23:59:59+05:30") };
    const { doc: runDoc } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: { payrollCode: "PAY-HR8-NOV", departmentId: opsDept._id, payrollPeriod: periodNov },
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    expect(runDoc.kernelMode).toBe(true);

    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_inputs", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "hr8-lock" });
    await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(runDoc._id),
      action: "compute",
      payload: { employeeInputs: { [String(legacyEmp._id)]: { tdsOverrideMinor: 150000 } } },
      actor: { kind: "user", id: adminId, role: "admin" },
      idempotencyKey: "hr8-comp",
    });

    // HR-09: payroll-checker flags duplicate bank account across employees (and never auto-approves)
    const chkRes = await runPayrollCheckerForRun(T, String(runDoc._id));
    expect(chkRes.flags.some((f) => f.code === "PAYROLL_DUPLICATE_BANK_ACCOUNT")).toBe(true);

    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "approve", actor: { kind: "user", id: approverId, role: "admin" }, idempotencyKey: "hr8-app" });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "finalise", actor: { kind: "user", id: approverId, role: "admin" }, idempotencyKey: "hr8-fin" });

    // HR-08: Bank file (masked default + revealed with DocumentAudit) & ECR/ESI/PT/TDS returns
    vi.mocked(auth).mockResolvedValue({ user: { id: approverId, tenantId: T, role: "finance" } } as any);
    const bfMasked = await (await getBankFile(new NextRequest(`http://localhost/api/v2/hr/payroll-runs/${runDoc._id}/bank-file`), { params: Promise.resolve({ id: String(runDoc._id) }) })).json();
    expect(bfMasked.count).toBe(2);
    expect(bfMasked.rows[0].accountNumberForBank).toBeUndefined();

    const bfCsvRes = await getBankFile(new NextRequest(`http://localhost/api/v2/hr/payroll-runs/${runDoc._id}/bank-file?format=csv&reveal=1`), { params: Promise.resolve({ id: String(runDoc._id) }) });
    expect(bfCsvRes.status).toBe(200);
    const csvText = await bfCsvRes.text();
    expect(csvText).toContain("50100099887766");
    expect(await DocumentAudit.exists({ tenantId: T, action: "bank_file_exported" })).toBeTruthy();

    const ecrTxtRes = await getStatutoryReturn(new NextRequest("http://localhost/api/v2/hr/statutory/ecr?month=11&year=2026&format=txt"), { params: Promise.resolve({ type: "ecr" }) });
    const ecrTxt = await ecrTxtRes.text();
    expect(ecrTxt).toContain("100999888777#/#Meera Joshi");

    const esiJson = await (await getStatutoryReturn(new NextRequest("http://localhost/api/v2/hr/statutory/esi?month=11&year=2026"), { params: Promise.resolve({ type: "esi" }) })).json();
    expect(esiJson.employeeCount).toBe(1); // Only HR8-E2 (gross ₹18k <= ₹21k ceiling) has ESI
    expect(esiJson.totalsMinor.employeeEsiMinor).toBe(13500);

    const ptJson = await (await getStatutoryReturn(new NextRequest("http://localhost/api/v2/hr/statutory/pt?month=11&year=2026"), { params: Promise.resolve({ type: "pt" }) })).json();
    expect(ptJson.totalsMinor.totalPtMinor).toBe(20000); // ₹200 for ₹50k earner; ₹0 below KA ₹25k slab

    const tdsJson = await (await getStatutoryReturn(new NextRequest("http://localhost/api/v2/hr/statutory/tds?month=11&year=2026"), { params: Promise.resolve({ type: "tds" }) })).json();
    expect(tdsJson.totalsMinor.totalTdsMinor).toBe(150000);

    // Remit statutory challan
    const remitRes = await postStatutoryRemit(
      new NextRequest("http://localhost/api/v2/hr/statutory/pt", {
        method: "POST",
        body: JSON.stringify({
          periodLabel: "11-2026",
          challanRef: "KA-PT-NOV26",
          runId: String(runDoc._id),
          items: [{ code: "PT", role: "statutory_payable", amountMinor: 20000 }],
        }),
      }),
      { params: Promise.resolve({ type: "pt" }) },
    );
    expect(remitRes.status).toBe(201);

    // HR-09: hr-ops clean leave approval proposal & human decision + eval suites
    const leave2 = await LeaveRequest.create({
      tenantId: T,
      employeeId: legacyEmp._id,
      leaveType: "casual",
      startDate: new Date("2026-12-05"),
      endDate: new Date("2026-12-06"),
      totalDays: 2,
      reason: "Personal",
      status: "pending",
    });
    const opsOut = await runHrOpsSweepForTenant(T);
    expect(opsOut.leaveProposalsCreated).toBeGreaterThanOrEqual(1);

    const prop: any = await AiActionProposal.findOne({ tenantId: T, agentId: "hr-ops", "params.docId": String(leave2._id) }).lean();
    expect(prop).toBeTruthy();
    await decideProposal({
      tenantId: T,
      proposalId: String(prop._id),
      decision: "approve",
      actor: { kind: "user", id: approverId, role: "hr" },
    });
    const updatedLeave: any = await LeaveRequest.findById(leave2._id).lean();
    expect(updatedLeave.status).toBe("approved");

    const evalRes = runMockedFinanceEvalSuites(["EVAL-payroll-checker", "EVAL-hr-ops"]);
    expect(evalRes["EVAL-payroll-checker"].passed).toBe(true);
    expect(evalRes["EVAL-hr-ops"].passed).toBe(true);

    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  }, 60_000);
});

