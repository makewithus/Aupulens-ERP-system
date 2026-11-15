/**
 * Phase 3: the finance chart series agree with the posted journal records they come from, and the opt-in flow grouping
 * (lib/charts/timeRange.ts) keeps those totals. Batch 3.2 (A-07): periods are IST business days/months on any server
 * timezone. Expected periods are written out by hand (not computed with the code under test). Run under TZ=UTC and
 * TZ=Asia/Kolkata. Skipped unless QA_RUN_DB_TESTS=1 (disposable local MongoDB only).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { buildPostedCashFlowSeries, buildPostedCashFlowTotals, buildPostedIncomeExpenseSeries } from "@/lib/accounting/reports";
import { bucketFlowSeries } from "@/lib/charts/timeRange";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-phase3-analytics";
const USER = new mongoose.Types.ObjectId().toString();
const id = (x: any) => String(x);

// Posted revenue (all received in cash) with its IST business day, written out by hand.
const REVENUE = [
  { at: "2026-09-10T00:00:00.000Z", amount: 1000, day: "2026-09-10" }, // date-only value (UTC midnight): keeps its day
  { at: "2026-10-05T00:00:00.000Z", amount: 2500, day: "2026-10-05" },
  { at: "2026-10-31T20:00:00.000Z", amount: 700, day: "2026-11-01" }, // 01:30 IST 1 Nov: the original A-07 case
  { at: "2026-10-31T18:29:59.999Z", amount: 50, day: "2026-10-31" }, // 23:59:59.999 IST 31 Oct: stays in October
  { at: "2026-11-03T00:00:00.000Z", amount: 300, day: "2026-11-03" },
  { at: "2026-12-31T19:00:00.000Z", amount: 400, day: "2027-01-01" }, // 00:30 IST 1 Jan: next year
  { at: "2027-03-31T18:29:00.000Z", amount: 60, day: "2027-03-31" }, // 23:59 IST 31 Mar: financial-year end
  { at: "2027-03-31T18:30:00.000Z", amount: 90, day: "2027-04-01" }, // 00:00 IST 1 Apr: next financial year
];
const EXPENSE = [{ at: "2026-10-20T00:00:00.000Z", amount: 400 }];
const MONTHS = { "2026-09": 1000, "2026-10": 2550, "2026-11": 1000, "2027-01": 400, "2027-03": 60, "2027-04": 90 };
const TOTAL = 5100;
const FROM = new Date("2026-09-01T00:00:00.000Z");

describe.skipIf(!run)(`finance chart series match the posted journal records (TZ=${process.env.TZ ?? "default"})`, () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Promise.all([Account.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
    await ensureChartOfAccounts(T, USER);
    const one = async (filter: object) => id(((await Account.findOne({ tenantId: T, ...filter }).lean()) as any)._id);
    const acct = {
      cash: await one({ account_type: "asset_cash" }),
      income: await one({ internal_group: "income" }),
      expense: await one({ internal_group: "expense" }),
    };
    let n = 0;
    const journal = (at: string, debit: string, credit: string, amount: number, status = "posted") =>
      JournalEntry.create({
        tenantId: T, status,
        header: { name: `P3-${++n}`, date: new Date(at), journalType: "general" },
        lineIds: [{ accountId: debit, debit: amount, credit: 0 }, { accountId: credit, debit: 0, credit: amount }],
      });
    for (const r of REVENUE) await journal(r.at, acct.cash, acct.income, r.amount);
    for (const e of EXPENSE) await journal(e.at, acct.expense, acct.cash, e.amount);
    // A draft must never reach a chart.
    await journal("2026-10-06T00:00:00.000Z", acct.cash, acct.income, 99_999, "draft");
  });

  afterAll(async () => {
    if (!run) return;
    await Promise.all([Account.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  it("monthly revenue and expenses equal the posted records per IST month, at midnight, month, year and FY ends", async () => {
    const series = await buildPostedIncomeExpenseSeries({ tenantId: T, startDate: FROM, groupBy: "month" });
    expect(Object.fromEntries(series.map((s) => [s.period, s.revenue]))).toEqual(MONTHS);
    expect(series.find((s) => s.period === "2026-10")!.expenses).toBe(400);
    expect(series.reduce((a, s) => a + s.revenue, 0)).toBe(TOTAL); // the 99,999 draft is excluded
    // The display label agrees with the period (no shifted month name).
    expect(series.map((s) => s.date)).toEqual(["Sep", "Oct", "Nov", "Jan", "Mar", "Apr"]);
  });

  it("daily cash keys are IST business days, and grouping them keeps the ledger totals", async () => {
    const daily = await buildPostedCashFlowSeries({ tenantId: T, startDate: FROM, groupBy: "day" });
    const inflowByDay = Object.fromEntries(daily.filter((d) => d.inflow > 0).map((d) => [d.date, d.inflow]));
    const expected: Record<string, number> = {};
    for (const r of REVENUE) expected[r.day] = (expected[r.day] ?? 0) + r.amount;
    expect(inflowByDay).toEqual(expected);

    const inflow = daily.map((d) => ({ date: d.date, value: d.inflow }));
    const totals = await buildPostedCashFlowTotals({ tenantId: T });
    expect(totals.inflow).toBe(TOTAL);
    // Monthly buckets of the daily series = the monthly ledger series, period by period.
    expect(Object.fromEntries(bucketFlowSeries(inflow, "M")!.map((m) => [m.date.slice(0, 7), m.value]))).toEqual(MONTHS);
    expect(bucketFlowSeries(inflow, "Y")!.map((y) => [y.label, y.value])).toEqual([["2026", 4550], ["2027", 550]]);
    expect(bucketFlowSeries(inflow, "Q")!.reduce((a, b) => a + b.value, 0)).toBe(totals.inflow);
  });
});
