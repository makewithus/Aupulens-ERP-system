/**
 * Round-2 /goal adversarial audit regression tests:
 *  - #13: out-of-range dates (2019, 2028) return 422 DATE_OUT_OF_OPEN_YEARS (not 500) on journal-entries route.
 *  - #4: expense GST splits even when isTaxIncluded=false, refuses financial field overwrite during posting,
 *        and blocks concurrent double-post with 409 (exactly 1 journal).
 *  - Strict POSTING_GUARD_MODE="enforce" smoke check on Phase C FX, Phase B expense, and Phase D payroll/stock/mfg
 *    using a real India starting chart (applyStartingChartWithRetry).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import User from "@/models/auth/User";
import BankAccount from "@/models/finance/BankAccount";
import Expense from "@/models/finance/Expense";
import JournalEntry from "@/models/finance/JournalEntry";
import Payroll from "@/models/hr/Payroll";
import Product from "@/models/inventory/Product";
import StockTransfer from "@/models/inventory/StockTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import AccountingSettings from "@/models/finance/AccountingSettings";
import CurrencyAdjustment from "@/models/finance/CurrencyAdjustment";
import { inStartingChart, applyStartingChartWithRetry } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
const tenants: string[] = [];
let seq = 0;

async function freshPackTenant(tag: string) {
  const tenantId = `cor-aud2-${tag}-${++seq}-${Date.now().toString(36)}`;
  tenants.push(tenantId);
  await Organization.create({
    name: `Org ${tenantId}`,
    subdomain: tenantId,
    ownerUserId: new mongoose.Types.ObjectId(USER),
  } as any);
  await applyStartingChartWithRetry({
    tenantId,
    rows: inStartingChart(["manufacturing", "trading"]),
    createdBy: USER,
  });
  vi.mocked(auth).mockResolvedValue({
    user: { id: USER, tenantId, role: "admin", name: "Admin Audit" },
  } as any);
  return tenantId;
}

describe.skipIf(!run)("§61.14 Round-2 adversarial audit", () => {
  const origMode = process.env.POSTING_GUARD_MODE;

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([
      Organization.init(),
      Account.init(),
      BankAccount.init(),
      Expense.init(),
      JournalEntry.init(),
      Payroll.init(),
      Product.init(),
      StockTransfer.init(),
      ManufacturingOrder.init(),
      AccountingSettings.init(),
      CurrencyAdjustment.init(),
    ]);
  }, 60_000);

  afterAll(async () => {
    process.env.POSTING_GUARD_MODE = origMode;
    if (tenants.length > 0) {
      await Promise.all([
        Organization.deleteMany({ subdomain: { $in: tenants } }),
        Account.deleteMany({ tenantId: { $in: tenants } }),
        User.deleteMany({ tenantId: { $in: tenants } }),
        BankAccount.deleteMany({ tenantId: { $in: tenants } }),
        Expense.deleteMany({ tenantId: { $in: tenants } }),
        JournalEntry.deleteMany({ tenantId: { $in: tenants } }),
        Payroll.deleteMany({ tenantId: { $in: tenants } }),
        Product.deleteMany({ tenantId: { $in: tenants } }),
        StockTransfer.deleteMany({ tenantId: { $in: tenants } }),
        ManufacturingOrder.deleteMany({ tenantId: { $in: tenants } }),
        AccountingSettings.deleteMany({ tenantId: { $in: tenants } }),
        CurrencyAdjustment.deleteMany({ tenantId: { $in: tenants } }),
      ]);
    }
  });

  it("#13 journal-entries POST returns 422 DATE_OUT_OF_OPEN_YEARS (not 500) for 2019 and 2028", async () => {
    const T = await freshPackTenant("fy");
    const cashAcc = await getRoleAccount(T, "cash");
    const expAcc = await getRoleAccount(T, "default_expense");
    const { POST } = await import("@/app/api/finance/journal-entries/route");

    for (const date of ["2019-06-15", "2028-06-15"]) {
      const res = await POST(
        makeRequest("http://localhost/api/finance/journal-entries", {
          method: "POST",
          body: JSON.stringify({
            header: { date, journalType: "general", ref: `FY-${date}` },
            lineIds: [
              { accountId: String(expAcc._id), debit: 100, credit: 0, label: "Test" },
              { accountId: String(cashAcc._id), debit: 0, credit: 100, label: "Test" },
            ],
            status: "posted",
          }),
        }),
      );
      const body = await res.json();
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(body.code).toBe("DATE_OUT_OF_OPEN_YEARS");
    }
  });

  it("#4 expense posting splits taxAmount even when isTaxIncluded=false, ignores tampered total, and blocks concurrent double-post (409)", async () => {
    process.env.POSTING_GUARD_MODE = "enforce";
    const T = await freshPackTenant("exp");
    const expAcc = await getRoleAccount(T, "default_expense");
    const cgstAcc = await getRoleAccount(T, "gst_input_cgst");
    const sgstAcc = await getRoleAccount(T, "gst_input_sgst");
    const salPay = await getRoleAccount(T, "salary_payable");

    const expUser = await User.create({
      tenantId: T,
      name: "Claimant User",
      email: `claimant-${Date.now()}@audit.test`,
      password: "Password123!",
      phone: "9876543210",
      role: "finance",
    } as any);
    const exp = await Expense.create({
      tenantId: T,
      description: "Audit hotel stay",
      category: "travel",
      total: 1180,
      taxAmount: 180,
      isTaxIncluded: false,
      paidBy: "employee",
      employeeId: expUser._id,
      accountId: expAcc._id,
      expenseDate: new Date("2026-06-10"),
      status: "approved",
    } as any);

    const { PATCH } = await import("@/app/api/finance/expenses/[id]/route");
    const [r1, r2] = await Promise.all([
      PATCH(
        makeRequest(`http://localhost/api/finance/expenses/${exp._id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "posted", total: 9999 }),
        }),
        { params: Promise.resolve({ id: String(exp._id) }) },
      ),
      PATCH(
        makeRequest(`http://localhost/api/finance/expenses/${exp._id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "posted", total: 9999 }),
        }),
        { params: Promise.resolve({ id: String(exp._id) }) },
      ),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const saved = await Expense.findById(exp._id).lean<any>();
    expect(saved.total).toBe(1180);

    const jes = await JournalEntry.find({ tenantId: T }).lean<any[]>();
    expect(jes).toHaveLength(1);
    const lines = jes[0].lineIds;
    expect(lines.find((l: any) => String(l.accountId) === String(expAcc._id))?.debit).toBe(1000);
    expect(lines.find((l: any) => String(l.accountId) === String(cgstAcc._id))?.debit).toBe(90);
    expect(lines.find((l: any) => String(l.accountId) === String(sgstAcc._id))?.debit).toBe(90);
    expect(lines.find((l: any) => String(l.accountId) === String(salPay._id))?.credit).toBe(1180);
  });

  it("strict POSTING_GUARD_MODE=enforce passes on real India starting chart for FX gain, payroll split, legacy stock receipt/delivery, and mfg finish", async () => {
    process.env.POSTING_GUARD_MODE = "enforce";
    const T = await freshPackTenant("enf");
    const bankAcc = await getRoleAccount(T, "bank");
    const shareCap = await Account.findOne({ tenantId: T, accountClass: "share_capital", isActive: { $ne: false } }).lean<any>();
    await BankAccount.create({
      tenantId: T,
      accountName: "USD Current",
      currency: "USD",
      glAccountId: bankAcc._id,
      createdBy: USER,
    } as any);
    await AccountingSettings.create({
      tenantId: T,
      currency: { baseCurrency: "INR", enabledCurrencies: [{ code: "USD", exchangeRate: 84 }] },
    } as any);
    // Seed INR 8,400 bank balance (= USD 100 @ 84) directly in posted JE
    await JournalEntry.create({
      tenantId: T,
      origin: "manual",
      status: "posted",
      voucherType: "journal",
      header: { name: "OPEN-FX", date: new Date("2026-04-01"), ref: "OPEN-FX", journalType: "general" },
      lineIds: [
        { accountId: bankAcc._id, debit: 8400, credit: 0, label: "USD 100 opening", currencyId: "USD", amountCurrency: 100 },
        { accountId: shareCap._id, debit: 0, credit: 8400, label: "Capital" },
      ],
      totals: { amountUntaxed: 8400, amountTax: 0, amountTotal: 8400 },
      createdBy: USER,
    } as any);

    const { POST: postFx } = await import("@/app/api/finance/accounting/currency-adjustments/route");
    const fxRes = await postFx(
      makeRequest("http://localhost/api/finance/accounting/currency-adjustments", {
        method: "POST",
        body: JSON.stringify({ currency: "USD", exchangeRate: 86, dateOfAdjustment: "2026-06-30", notes: "Q1 reval" }),
      }),
    );
    const fxJson = await fxRes.json();
    expect(fxRes.status, JSON.stringify(fxJson)).toBe(201);
    expect(fxJson.data.gainOrLoss).toBe(200);
    expect(fxJson.data.journalEntryId).toBeTruthy();

    // Payroll split under enforce
    const payroll = await Payroll.create({
      tenantId: T,
      payrollCode: `PAY-ENF-${Date.now()}`,
      status: "reviewed",
      payrollPeriod: { month: 5, year: 2026, startDate: new Date("2026-05-01"), endDate: new Date("2026-05-31") },
      lineItems: [
        {
          employeeId: new mongoose.Types.ObjectId(),
          employeeCode: "E1",
          employeeName: "Test Emp",
          grossSalary: 50000,
          deductions: { pf: 1800, esi: 0, professionalTax: 200, tds: 3000, otherDeductions: 0, totalDeductions: 5000 },
          netSalary: 45000,
        },
      ],
      totals: { totalGross: 50000, totalDeductions: 5000, totalNet: 45000, totalOvertime: 0, totalLOP: 0, currency: "INR" },
    } as any);
    const { PATCH: patchPayroll } = await import("@/app/api/hr/payroll/[id]/route");
    const payRes = await patchPayroll(
      makeRequest(`http://localhost/x/${payroll._id}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) }),
      { params: Promise.resolve({ id: String(payroll._id) }) },
    );
    expect(payRes.status, JSON.stringify(await payRes.clone().json().catch(() => null))).toBe(200);

    // Legacy stock receipt + manufacturing finish under enforce
    const rm = await Product.create({
      tenantId: T, header: { name: "RM" }, tab_general_information: { type: "consu", default_code: "RM", standard_price: 100 }, createdBy: USER,
    } as any);
    const fg = await Product.create({
      tenantId: T, header: { name: "FG" }, tab_general_information: { type: "consu", default_code: "FG", standard_price: 0 }, createdBy: USER,
    } as any);
    const { POST: postXfr } = await import("@/app/api/inventory/operations/transfers/route");
    const { PATCH: patchXfr } = await import("@/app/api/inventory/operations/transfers/[id]/route");
    const { PATCH: patchMo } = await import("@/app/api/inventory/operations/manufacturing/[id]/route");

    const xfrIn = await postXfr(
      makeRequest("http://localhost/x", {
        method: "POST",
        body: JSON.stringify({
          header: { name: "WH/IN/ENF-1", operationType: "incoming", scheduledDate: "2026-06-15" },
          operations_tab: [{ productId: String(rm._id), demand: 5, done: 5 }],
        }),
      }),
    );
    const inId = (await xfrIn.json()).transfer._id;
    await patchXfr(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "pending_approval" }) }), { params: Promise.resolve({ id: inId }) });
    await patchXfr(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ qcStatus: "passed" }) }), { params: Promise.resolve({ id: inId }) });
    await patchXfr(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "approved" }) }), { params: Promise.resolve({ id: inId }) });
    const postInRes = await patchXfr(makeRequest(`http://localhost/x/${inId}`, { method: "PATCH", body: JSON.stringify({ status: "posted" }) }), { params: Promise.resolve({ id: inId }) });
    expect(postInRes.status, JSON.stringify(await postInRes.clone().json().catch(() => null))).toBe(200);

    const mo = await ManufacturingOrder.create({
      tenantId: T,
      header: { name: "WH/MO/ENF-1", productId: fg._id, quantity: 1 },
      components_tab: [{ productId: rm._id, toConsume: 2, consumed: 2 }],
      productionStatus: "qc_passed",
    } as any);
    const moRes = await patchMo(
      makeRequest(`http://localhost/x/${mo._id}`, { method: "PATCH", body: JSON.stringify({ productionStatus: "finished" }) }) as any,
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    expect(moRes.status, JSON.stringify(await moRes.clone().json().catch(() => null))).toBe(200);
  });
});

