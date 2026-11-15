/**
 * /api/finance/summary must only report what the ledger supports. Reports and models are mocked, so this proves the
 * route's calculations and empty states, not the ledger queries themselves.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  auth: vi.fn(), journal: vi.fn(), cash: vi.fn(), aged: vi.fn(), income: vi.fn(), daily: vi.fn(), category: vi.fn(),
  chain: () => { const c: any = {}; for (const k of ["populate", "sort", "limit", "select"]) c[k] = () => c; c.lean = async () => []; return c; },
}));

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/finance/Invoice", () => ({ default: { find: () => h.chain() } }));
vi.mock("@/models/finance/Expense", () => ({ default: { find: () => h.chain() } }));
vi.mock("@/models/inventory/StockTransfer", () => ({ default: { find: () => h.chain() } }));
vi.mock("@/lib/accounting/reports", () => ({
  buildPostedJournalReport: h.journal, buildPostedCashFlowTotals: h.cash, buildAgedPartnerReport: h.aged,
  buildPostedIncomeExpenseSeries: h.income, buildPostedCashFlowSeries: h.daily, buildPostedCategoryBreakdown: h.category,
}));

import { GET } from "@/app/api/finance/summary/route";

const NO_DATA_FIELDS = ["currentRatio", "quickRatio", "profitMargin", "avgCollectionPeriod", "payablesTurnover", "cashRunway", "effectiveCash"];
const report = (income = 0, expense = 0, expenseAccounts: Record<string, any> = {}) => ({
  income: { total: income, accounts: {} }, expense: { total: expense, accounts: expenseAccounts }, asset: { total: 0, accounts: {} },
});
const aged = (total: number) => ({ totals: { total, current: total, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 } });
const summary = async () => (await (await GET()).json()).summary;

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "u", role: "admin", tenantId: "t1" } });
  h.journal.mockResolvedValue(report());
  h.cash.mockResolvedValue({ inflow: 0, outflow: 0, net: 0 });
  h.aged.mockResolvedValue(aged(0));
  h.income.mockResolvedValue([]);
  h.daily.mockResolvedValue([]);
  h.category.mockResolvedValue([]);
});

describe("finance summary with no ledger data", () => {
  it("reports no data instead of a placeholder or an assumed zero", async () => {
    const s = await summary();
    for (const field of NO_DATA_FIELDS) expect(s.matrices[field], field).toBeNull();
    expect(s.matrices.ebitda).toBeNull();
    expect(s.matrices.operatingMargin).toBeNull();
  });

  it("invents no chart data or expense categories", async () => {
    const s = await summary();
    expect(s.expenseBreakdown).toEqual([]);
    expect(s.monthlyPerformance).toEqual([]);
    expect(s.revenueTimeline).toEqual([]);
  });

  it("contains none of the removed fabricated figures", async () => {
    const text = JSON.stringify(await summary());
    for (const fabricated of ["1250000", "180000", "640000", "2.45", "2.15", "18.4", "22.8", "Salaries & Benefits"]) expect(text).not.toContain(fabricated);
  });
});

describe("finance summary with posted data", () => {
  beforeEach(() => {
    h.journal.mockResolvedValue(report(1000000, 400000, { rent: { name: "Rent", amount: 400000 } }));
    h.aged.mockImplementation(async ({ type }: { type: string }) => aged(type === "receivable" ? 300000 : 150000));
    // The all-dates call has no startDate; the 30-day calls do.
    h.cash.mockImplementation(async (a: { startDate?: Date }) => (a.startDate ? { inflow: 1000, outflow: 900, net: 100 } : { inflow: 900000, outflow: 100000, net: 800000 }));
    h.income.mockResolvedValue([{ date: "Oct", period: "2026-10", revenue: 1000000, expenses: 400000 }]);
  });

  it("takes cash from the whole posted history, not the 30-day window", async () => {
    const s = await summary();
    expect(h.cash).toHaveBeenCalledWith({ tenantId: "t1" });
    expect(s.matrices.effectiveCash).toBe(800000);
  });

  it("calculates the ratios from real figures", async () => {
    expect((await summary()).matrices).toMatchObject({
      currentRatio: 2, quickRatio: 7.33, profitMargin: 60, avgCollectionPeriod: 9, payablesTurnover: 2.7, cashRunway: 2, workingCapital: 150000,
    });
  });

  it("keeps real series and expense accounts", async () => {
    const s = await summary();
    expect(s.expenseBreakdown).toEqual([{ name: "Rent", value: 400000 }]);
    // A-05: the month label carries its year (the 12-month window spans two years); value stays gross revenue.
    expect(s.monthlyPerformance).toEqual([{ date: "Oct 2026", period: "2026-10", revenue: 1000000, expenses: 400000, value: 1000000, net: 600000 }]);
  });

  it("labels each aging bucket with the days-past-due range it holds (A-01)", async () => {
    h.aged.mockResolvedValue({ totals: { total: 15, current: 1, "1-30": 2, "31-60": 3, "61-90": 4, "90+": 5 } });
    const s = await summary();
    for (const side of [s.accountsReceivable, s.accountsPayable]) {
      expect(side.buckets.map((b: any) => [b.label, b.amount])).toEqual([
        ["Not Yet Due", 1], ["1-30 Days Overdue", 2], ["31-60 Days Overdue", 3], ["61-90 Days Overdue", 4], ["90+ Days Overdue", 5],
      ]);
      expect(side.overdue).toBe(14);
    }
  });

  it("shows a genuine negative or zero balance, which differs from no data", async () => {
    h.cash.mockImplementation(async (a: { startDate?: Date }) => (a.startDate ? { inflow: 0, outflow: 0, net: 0 } : { inflow: 100, outflow: 500, net: -400 }));
    expect((await summary()).matrices.effectiveCash).toBe(-400);
    h.cash.mockImplementation(async (a: { startDate?: Date }) => (a.startDate ? { inflow: 0, outflow: 0, net: 0 } : { inflow: 500, outflow: 500, net: 0 }));
    expect((await summary()).matrices.effectiveCash).toBe(0);
  });

  it("is scoped to the caller's tenant, and other roles are refused", async () => {
    await summary();
    for (const [args] of [...h.journal.mock.calls, ...h.cash.mock.calls, ...h.aged.mock.calls]) expect(args.tenantId).toBe("t1");
    h.auth.mockResolvedValue({ user: { id: "u", role: "sales", tenantId: "t1" } });
    expect((await GET()).status).toBe(401);
  });
});
