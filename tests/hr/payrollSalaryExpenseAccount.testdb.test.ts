/**
 * Acc-5100: payroll approval picks the real Salary Expense account on the seeded charts, never account 5100 (COGS on
 * the legacy chart), and refuses with nothing written when the account is missing or ambiguous.
 * Disposable local MongoDB only; skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Payroll from "@/models/hr/Payroll";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { seedNewChartOfAccounts } from "@/lib/accounting/coa-feature-seeder";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
let n = 0;

async function workspace(charts: { legacy?: boolean; feature?: boolean }) {
  const tenantId = `tenant-payroll-5100-${++n}`;
  if (charts.legacy) await ensureChartOfAccounts(tenantId, USER);
  if (charts.feature) await seedNewChartOfAccounts(tenantId, USER);
  // ACC-08: payroll no longer creates Salary Payable; the legacy chart has none, so a legacy-only workspace gets one
  // (as payroll's old C-36 fallback made it), and the salary_payable role finds it.
  if (charts.legacy && !charts.feature) {
    await Account.create({ tenantId, code: "Payroll-005", name: "Salary Payable", account_type: "liability_current", internal_group: "liability", createdBy: USER });
  }
  vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId, role: "admin" } } as any);
  return tenantId;
}

async function approve(tenantId: string, lineItems: Array<{ grossSalary: number; netSalary: number }> = []) {
  const p = await Payroll.create({
    tenantId, payrollCode: `PAY-${new mongoose.Types.ObjectId()}`, status: "reviewed",
    payrollPeriod: { month: 5, year: 2026, startDate: new Date("2026-05-01"), endDate: new Date("2026-05-31") },
    lineItems: lineItems.map((li, i) => ({ employeeId: new mongoose.Types.ObjectId(), employeeCode: `E${i}`, employeeName: `Employee ${i}`, ...li })),
    totals: { totalGross: 50000, totalNet: 45000 },
  });
  const { PATCH } = await import("@/app/api/hr/payroll/[id]/route");
  const res = await PATCH(
    makeRequest(`http://localhost/api/hr/payroll/${p._id}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) }),
    { params: Promise.resolve({ id: String(p._id) }) },
  );
  return { res, json: await res.json(), payrollId: p._id };
}

/** The accrual journal's debit and credit accounts. */
async function accrual(tenantId: string) {
  const je: any = await JournalEntry.findOne({ tenantId, "header.ref": /^PAY-/ }).lean();
  const dr = je.lineIds.find((l: any) => l.debit > 0);
  const cr = je.lineIds.find((l: any) => l.credit > 0);
  return {
    debit: (await Account.findById(dr.accountId).lean()) as any,
    credit: (await Account.findById(cr.accountId).lean()) as any,
    amounts: [dr.debit, cr.credit],
  };
}

async function expectRefusedWithNothingWritten(tenantId: string, message: RegExp) {
  const accountsBefore = await Account.countDocuments({ tenantId });
  const { res, json, payrollId } = await approve(tenantId);
  expect(res.status).toBe(422);
  expect(json.error).toMatch(message);
  expect(((await Payroll.findById(payrollId).lean()) as any).status).toBe("reviewed");
  expect(await JournalEntry.countDocuments({ tenantId })).toBe(0);
  expect(await Account.countDocuments({ tenantId })).toBe(accountsBefore);
}

describe.skipIf(!run)("payroll Salary Expense account selection (Acc-5100)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Account.init(), JournalEntry.init(), Payroll.init()]);
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
  });

  it("legacy chart: debits Salary Expense 5200, credits a liability, never touches COGS 5100", async () => {
    const t = await workspace({ legacy: true });
    const cogs: any = await Account.findOne({ tenantId: t, code: "5100" }).lean();
    expect(cogs.name).toMatch(/Cost of Goods Sold/);
    const { res } = await approve(t);
    expect(res.status).toBe(200);
    const { debit, credit, amounts } = await accrual(t);
    expect(debit.code).toBe("5200");
    expect(debit.account_type).toBe("expense");
    expect(credit.internal_group).toBe("liability");
    expect(amounts).toEqual([50000, 50000]);
    expect(await Account.countDocuments({ tenantId: t, code: "5100" })).toBe(1);
  });

  it("feature chart only: debits 'Salaries and Employee Wages' and creates no 5100", async () => {
    const t = await workspace({ feature: true });
    const { res } = await approve(t);
    expect(res.status).toBe(200);
    const { debit, credit } = await accrual(t);
    expect(debit.name).toBe("Salaries and Employee Wages");
    expect(credit.name).toBe("Net Salary Payable");
    expect(await Account.countDocuments({ tenantId: t, code: "5100" })).toBe(0);
  });

  it("both charts (a normal signup workspace): keeps the existing choice, Salary Expense 5200", async () => {
    const t = await workspace({ legacy: true, feature: true });
    const { res } = await approve(t);
    expect(res.status).toBe(200);
    expect((await accrual(t)).debit.code).toBe("5200");
  });

  it("missing Salary Expense: refused with a clear error, nothing written", async () => {
    const t = await workspace({ legacy: true });
    await Account.deleteOne({ tenantId: t, code: "5200" });
    await expectRefusedWithNothingWritten(t, /Payroll accounting failed: no Salary Expense account found/);
  });

  it("ambiguous Salary Expense accounts: refused with a clear error, nothing written", async () => {
    const t = await workspace({ legacy: true });
    await Account.create({ tenantId: t, code: "5210", name: "Salary Expense - Admin", account_type: "expense", internal_group: "expense", createdBy: USER });
    await expectRefusedWithNothingWritten(t, /more than one Salary Expense account matches/);
  });

  it("an account 5100 named 'Salary Expense' (old fallback) is never selected", async () => {
    const t = await workspace({});
    await Account.create({ tenantId: t, code: "5100", name: "Salary Expense", account_type: "expense", internal_group: "expense", createdBy: USER });
    await Account.create({ tenantId: t, code: "Payroll-005", name: "Net Salary Payable", account_type: "liability_current", internal_group: "liability", createdBy: USER });
    await expectRefusedWithNothingWritten(t, /no Salary Expense account found/);

    await seedNewChartOfAccounts(t, USER);
    const { res } = await approve(t);
    expect(res.status).toBe(200);
    expect((await accrual(t)).debit.name).toBe("Salaries and Employee Wages");
  });

  it("§67.10 D2: the journal carries payrollRunId; a run whose rows tie out needs no employee on Salaries payable (H-06)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = await workspace({ legacy: true });
      const { res, payrollId } = await approve(t, [{ grossSalary: 30000, netSalary: 27000 }, { grossSalary: 20000, netSalary: 18000 }]);
      expect(res.status).toBe(200);
      const je: any = await JournalEntry.findOne({ tenantId: t, "header.ref": /^PAY-/ }).lean();
      expect(String(je.payrollRunId)).toBe(String(payrollId));
      expect((await accrual(t)).credit.accountClass).toBe("employee_payable");
      expect(je.guard.rules.filter((r: string) => r.startsWith("H-06"))).toEqual([]);

      // rows that don't add up to the totals: still posts (observe), with H-06 recorded
      const t2 = await workspace({ legacy: true });
      expect((await approve(t2, [{ grossSalary: 30000, netSalary: 27000 }])).res.status).toBe(200);
      const je2: any = await JournalEntry.findOne({ tenantId: t2, "header.ref": /^PAY-/ }).lean();
      expect(je2.guard).toMatchObject({ mode: "observe" });
      expect(je2.guard.rules.some((r: string) => r.startsWith("H-06"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
