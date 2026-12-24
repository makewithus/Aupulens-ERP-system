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
import Dimension from "@/models/finance/Dimension";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import TransactionLock from "@/models/finance/TransactionLock";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import Payroll from "@/models/hr/Payroll";
import Payslip from "@/models/hr/Payslip";
import SalaryStructure from "@/models/hr/SalaryStructure";
import StatutoryScheme from "@/models/hr/StatutoryScheme";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { postEvent } from "@/lib/accounting/postEvent";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { createDocument, transition } from "@/lib/kernel";
import { evaluateSalaryFormula, FormulaSyntaxError, validateSalaryFormula } from "@/lib/hr/formulaEvaluator";
import { encryptEmployeeIds, ensureEmployeeParty, maskEmployeeForAgent, revealSensitiveString, tokenizeEmployeeBank } from "@/lib/hr/employeePrivacy";
import { computePayslip, PayrollEngineError } from "@/lib/hr/payrollEngine";
import { resolveEffectiveSchemes, seedStatutorySchemesForTenant } from "@/lib/hr/statutorySchemes";
import { GET as getSchemes, POST as postScheme } from "@/app/api/v2/hr/statutory-schemes/route";
import { GET as getReviewPayslips } from "@/app/api/v2/hr/payroll-runs/[id]/payslips/route";
import { GET as getExplainPayslip } from "@/app/api/v2/hr/payslips/[id]/explain/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

function buildNovWeekdays2026(skipDates: string[] = []): Array<{ date: Date; status: "present" }> {
  const out: Array<{ date: Date; status: "present" }> = [];
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.UTC(2026, 10, d, 6, 30));
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) continue;
    const iso = dt.toISOString().slice(0, 10);
    if (skipDates.includes(iso)) continue;
    out.push({ date: dt, status: "present" });
  }
  return out;
}

describe.skipIf(!run)("Stage 7 HR-01..06: Party privacy, safe formulas, statutory schemes, GT-PAY-1/2/3 & payroll events", () => {
  const adminId = new mongoose.Types.ObjectId().toString();
  const approverId = new mongoose.Types.ObjectId().toString();
  const empUserId = new mongoose.Types.ObjectId().toString();
  const T = "tenant-hr01-06";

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
      Attendance.init(),
      Payroll.init(),
      Payslip.init(),
      SalaryStructure.init(),
      StatutoryScheme.init(),
      Party.init(),
      PartyRole.init(),
    ]);

    await Organization.create({
      name: "HR Test Co",
      subdomain: T,
      ownerUserId: adminId,
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { hr: { enabled: true } },
      },
    });
    const chart = inStartingChart();
    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: chart });
    await ensureDefaultPostingRules();
    await seedStatutorySchemesForTenant(T, { actorId: adminId });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("HR-01..03: encrypted employee privacy, AST formula safety (no eval), and Zod-validated statutory scheme API", async () => {
    const sealed = encryptEmployeeIds({ pan: "ABCDE1234F", uan: "100123456789", esicIp: "3100123456" });
    expect(sealed.panLast4).toBe("234F");
    expect(revealSensitiveString(sealed.panEnc)).toBe("ABCDE1234F");

    const tok = tokenizeEmployeeBank(T, "98765432101234", "HDFC0001234");
    expect(tok.accountTokenRef).toMatch(/^vault:\/\/hr\/bank\//);
    expect(tok.maskedAccount).toMatch(/^\*+1234$/);

    const partyId = await ensureEmployeeParty({
      tenantId: T,
      legalName: "Asha Rao",
      email: "asha@hr01.test",
      phone: "9888811111",
      pan: "ABCDE1234F",
      actorUserId: adminId,
    });
    expect(partyId).toBeTruthy();

    const masked = maskEmployeeForAgent({
      _id: new mongoose.Types.ObjectId(),
      employeeCode: "E-01",
      firstName: "Asha",
      lastName: "Rao",
      ids: sealed,
      bank: tok,
      salary: { basic: 30000, grossSalary: 50000 },
    });
    expect((masked as any).ids).toBeUndefined();
    expect((masked as any).salary).toBeUndefined();
    expect((masked as any).bankMasked.tokenPresent).toBe(true);

    // Formula parser safety
    expect(evaluateSalaryFormula("ctc / 12 * 0.5", { ctc: 72000000 })).toBe(3000000);
    expect(() => validateSalaryFormula("process.exit(1)")).toThrow(FormulaSyntaxError);
    expect(() => validateSalaryFormula("__proto__.pollute")).toThrow(FormulaSyntaxError);

    // Statutory schemes API + Zod validation
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const badRes = await postScheme(
      new NextRequest("http://localhost/api/v2/hr/statutory-schemes", {
        method: "POST",
        body: JSON.stringify({ code: "PT", stateCode: "MH", effectiveFrom: "2026-04-01", params: { slabs: [] } }),
      }),
    );
    expect(badRes.status).toBe(422);

    const listRes = await getSchemes(new NextRequest("http://localhost/api/v2/hr/statutory-schemes?code=PT&stateCode=KA"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.schemes).toHaveLength(1);
    expect(listJson.schemes[0].params.slabs[1].taxMinor).toBe(20000);
  });

  it("HR-04..05: GT-PAY-1 (exact paise & enforce GL), GT-PAY-2 (ATTENDANCE_INCOMPLETE & LOP), Code on Wages 50% rule & GT-PAY-3 SoD", async () => {
    const schemesKa = await resolveEffectiveSchemes(T, new Date("2026-11-30"), "KA");
    const periodNov = {
      month: 11,
      year: 2026,
      from: new Date("2026-11-01T00:00:00+05:30"),
      to: new Date("2026-11-30T23:59:59+05:30"),
    };

    const struct = await SalaryStructure.create({
      tenantId: T,
      name: "Standard KA",
      version: 1,
      components: [
        { code: "BASIC", kind: "earning", formula: "3000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "HRA", kind: "earning", formula: "1200000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "SPECIAL", kind: "earning", formula: "800000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    });

    // GT-PAY-2a: missing 2 weekdays fails ATTENDANCE_INCOMPLETE listing both dates
    const incompleteAtt = buildNovWeekdays2026(["2026-11-10", "2026-11-11"]);
    expect(() =>
      computePayslip(
        { _id: "e-gt2", employeeCode: "GT2", workStateCode: "KA", dateOfJoining: new Date("2026-01-01") },
        struct,
        periodNov,
        incompleteAtt,
        { tdsOverrideMinor: 150000 },
        schemesKa,
      ),
    ).toThrowError(PayrollEngineError);

    // GT-PAY-2b: 2 absent days in 30-day Nov -> LOP = 50,000 * 2 / 30 = ₹3,333.33 (333333 paise)
    const absentAtt = buildNovWeekdays2026().map((r) =>
      r.date.toISOString().slice(0, 10) === "2026-11-10" || r.date.toISOString().slice(0, 10) === "2026-11-11"
        ? { date: r.date, status: "absent" }
        : r,
    );
    const lopSlip = computePayslip(
      { _id: "e-gt2", employeeCode: "GT2", workStateCode: "KA", dateOfJoining: new Date("2026-01-01") },
      struct,
      periodNov,
      absentAtt,
      { tdsOverrideMinor: 150000 },
      schemesKa,
    );
    expect(lopSlip.days.payable).toBe(28);
    expect(lopSlip.days.lop).toBe(2);
    expect(lopSlip.lopMinor).toBe(333333);

    // Code on Wages 50% add-back: Basic ₹20,000 (40%), Special ₹30,000 (60%) -> add-back ₹5,000 -> wagesForPf = ₹25,000, PF = ₹3,000
    const addBackStruct = {
      components: [
        { code: "BASIC", kind: "earning" as const, formula: "2000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "SPECIAL", kind: "earning" as const, formula: "3000000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    };
    const fullAtt = buildNovWeekdays2026();
    const addBackSlip = computePayslip(
      { _id: "e-cw50", employeeCode: "CW50", workStateCode: "KA", dateOfJoining: new Date("2026-01-01") },
      addBackStruct,
      periodNov,
      fullAtt,
      { tdsOverrideMinor: 0 },
      schemesKa,
    );
    expect(addBackSlip.wagesAddBackMinor).toBe(500000);
    expect(addBackSlip.wagesForPfMinor).toBe(2500000);
    expect(addBackSlip.lines.find((l) => l.code === "PF_EMP")?.amountMinor).toBe(300000);

    // COR-23: 4 overtime hours on basic 20,800 pay 4 x 20,800/26/8 x 1.5 = 600, and bear ESI but do not end its cover
    const otSlip = (basic: number, overtime: number) =>
      computePayslip(
        { _id: "e-ot", employeeCode: "OT", workStateCode: "KA", dateOfJoining: new Date("2026-01-01"), salary: { basic } },
        null,
        periodNov,
        fullAtt.map((a, i) => (i === 0 ? { ...a, overtime } : a)),
        { tdsOverrideMinor: 0 },
        schemesKa,
      );
    const ot = otSlip(20800, 4);
    expect(ot.lines.find((l) => l.code === "OVERTIME")).toMatchObject({ kind: "earning", amountMinor: 60000, accountRole: "salary_expense" });
    expect(ot.grossMinor).toBe(2140000);
    expect(ot.wagesForPfMinor).toBe(otSlip(20800, 0).wagesForPfMinor);
    expect(ot.lines.find((l) => l.code === "ESI_EMP")?.baseMinor).toBe(2140000);
    expect(otSlip(20800, 0).lines.some((l) => l.code === "OVERTIME")).toBe(false);

    // Full kernel flow + GT-PAY-1 + GT-PAY-3 SoD + review console + explain
    const dept = await Department.create({ tenantId: T, name: "Finance", code: "FIN" });
    const bankAcc = await Account.findOne({ tenantId: T, code: "110210" }).lean<any>();
    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "GT-PAY-01",
      userId: empUserId,
      firstName: "Karthik",
      lastName: "N",
      email: "karthik@hr01.test",
      phone: "9900112233",
      departmentId: dept._id,
      workStateCode: "KA",
      taxRegime: "new",
      structureId: struct._id,
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
      bank: tokenizeEmployeeBank(T, "123400005678", "HDFC0000123"),
    });
    await Attendance.insertMany(fullAtt.map((a) => ({ tenantId: T, employeeId: emp._id, date: a.date, status: "present" })));

    const { doc: createdRun } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: {
        payrollCode: "PAY-2026-11",
        kernelMode: true,
        departmentId: dept._id,
        payrollPeriod: { month: 11, year: 2026, startDate: periodNov.from, endDate: periodNov.to },
      },
      actor: { kind: "user", id: adminId, role: "admin" },
    });

    await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(createdRun._id),
      action: "lock_inputs",
      actor: { kind: "user", id: adminId, role: "admin" },
      idempotencyKey: "hr-lock-nov",
    });

    await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(createdRun._id),
      action: "compute",
      payload: { employeeInputs: { [String(emp._id)]: { tdsOverrideMinor: 150000 } } },
      actor: { kind: "user", id: adminId, role: "admin" },
      idempotencyKey: "hr-comp-nov",
    });

    // GT-PAY-3 SoD: compute actor cannot approve -> 403 SOD_VIOLATION
    await expect(
      transition({
        tenantId: T,
        docType: "hr.payroll_run",
        docId: String(createdRun._id),
        action: "approve",
        actor: { kind: "user", id: adminId, role: "admin" },
        idempotencyKey: "hr-appr-same",
      }),
    ).rejects.toMatchObject({ code: "SOD_VIOLATION", status: 403 });

    // A locked month saves neither the approval nor a journal.
    const locked = await TransactionLock.create({ tenantId: T, module: "accountant", isLocked: true, lockedUpToDate: new Date("2026-12-01"), createdBy: adminId } as any);
    await expect(
      transition({ tenantId: T, docType: "hr.payroll_run", docId: String(createdRun._id), action: "approve", actor: { kind: "user", id: approverId, role: "admin" }, idempotencyKey: "hr-appr-locked" }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED", status: 422 });
    expect((await Payroll.findById(createdRun._id).lean<any>()).status).toBe("computed");
    await TransactionLock.deleteOne({ _id: locked._id });

    // Second user approves, which posts the journal (under enforce) -> mark_paid
    const finRes = await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(createdRun._id),
      action: "approve",
      actor: { kind: "user", id: approverId, role: "admin" },
      idempotencyKey: "hr-appr-bob",
    });

    expect(finRes.doc.status).toBe("finalised");

    const je: any = await JournalEntry.findById(finRes.doc.salaryExpenseJournalId).lean();
    expect(je.status).toBe("posted");
    const totalDr = je.lineIds.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
    const totalCr = je.lineIds.reduce((s: number, l: any) => s + Number(l.credit || 0), 0);
    expect(totalDr).toBe(53825);
    expect(totalCr).toBe(53825);
    expect(je.lineIds.some((l: any) => l.dimensions?.departmentId === "FIN")).toBe(true);

    const paidRes = await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(createdRun._id),
      action: "mark_paid",
      payload: { bankAccountId: String(bankAcc._id), disbursementRef: "UTR-NOV-01" },
      actor: { kind: "user", id: approverId, role: "admin" },
      idempotencyKey: "hr-paid-nov",
    });
    expect(paidRes.doc.status).toBe("paid");

    // Review console & Explain routes (including self-service scoping check for employee role)
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "hr" } } as any);
    const revRes = await getReviewPayslips(
      new NextRequest(`http://localhost/api/v2/hr/payroll-runs/${createdRun._id}/payslips?varianceOver=0.1`),
      { params: Promise.resolve({ id: String(createdRun._id) }) },
    );
    expect(revRes.status).toBe(200);
    const revJson = await revRes.json();
    expect(revJson.rows).toHaveLength(1);
    expect(revJson.rows[0].netMinor).toBe(4470000);

    const psId = revJson.rows[0].payslipId;
    vi.mocked(auth).mockResolvedValue({ user: { id: empUserId, tenantId: T, role: "employee" } } as any);
    const expRes = await getExplainPayslip(
      new NextRequest(`http://localhost/api/v2/hr/payslips/${psId}/explain`),
      { params: Promise.resolve({ id: psId }) },
    );
    expect(expRes.status).toBe(200);
    const expJson = await expRes.json();
    expect(expJson.explanation.lines.some((l: any) => l.code === "PF_EMP" && l.amountMinor === 360000)).toBe(true);

    // HR-06: hr.statutory.remitted + hr.expense_claim.approved + hr.fnf.settled under enforce
    const travelAcc = await Account.findOne({ tenantId: T, code: "610610" }).lean<any>();
    const remRes = await postEvent(
      { tenantId: T, actor: { kind: "user", id: approverId, role: "admin" } },
      {
        type: "hr.statutory.remitted",
        docId: "challan-nov-26",
        occurredAt: new Date("2026-12-07"),
        payload: {
          periodLabel: "11-2026",
          total: 9125,
          items: [
            { code: "PF_PT", role: "statutory_payable", amount: 7625 },
            { code: "TDS_392", role: "tds_payable", amount: 1500 },
          ],
        },
      },
    );
    expect(remRes.ok ? { ok: true } : remRes).toEqual({ ok: true });

    const expClaimRes = await postEvent(
      { tenantId: T, actor: { kind: "user", id: approverId, role: "admin" } },
      {
        type: "hr.expense_claim.approved",
        docId: "exp-claim-nov-1",
        occurredAt: new Date("2026-11-28"),
        payload: {
          partnerId: String(emp._id),
          total: 1180,
          lines: [{ amount: 1000, accountId: String(travelAcc._id), description: "Client trip" }],
          taxes: [{ kind: "igst", amount: 180 }],
        },
      },
    );
    expect(expClaimRes.ok ? { ok: true } : expClaimRes).toEqual({ ok: true });

    const fnfRes = await postEvent(
      { tenantId: T, actor: { kind: "user", id: approverId, role: "admin" } },
      {
        type: "hr.fnf.settled",
        docId: "fnf-emp-1",
        occurredAt: new Date("2026-11-30"),
        payload: {
          partnerId: String(emp._id),
          employeeName: "Karthik N",
          components: [{ code: "ENCASHMENT", role: "salary_expense", amount: 10000 }],
          netPayable: 10000,
        },
      },
    );
    expect(fnfRes.ok ? { ok: true } : fnfRes).toEqual({ ok: true });

    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  }, 60_000);
});

