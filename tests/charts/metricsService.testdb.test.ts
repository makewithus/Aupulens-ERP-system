/**
 * CH-01..CH-03 (PRD §63.7) on a disposable local MongoDB: every ledger metric bucket equals the ACC-12
 * statement row for that month to the paisa, on both D13 paths (ledger store and posted journals),
 * with identical results; IST business-day buckets; ≤ 2 aggregations per call; route auth, tenant
 * scope and RBAC per metric.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement, type StatementType } from "@/lib/accounting/statements/engine";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { chartSeriesResponseSchema, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { GET as seriesGET } from "@/app/api/analytics/v1/series/route";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";
import { plDrill } from "@/components/finance/charts/FinanceCharts";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-ch01-flagged"; // cut over (D13): reads journal_lines
const TU = "t-ch01-legacy"; // not cut over: reads posted journals
const TE = "t-ch01-empty";
const TENANTS = [TF, TU, TE];
const USER = new mongoose.Types.ObjectId().toString();

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q),
    JournalEntry.deleteMany(q), JournalLine.deleteMany(q), LedgerBalance.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function chart(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  const accts = await Account.find({ tenantId: T }).lean<any[]>();
  return Object.fromEntries(accts.map((a) => [a.code, String(a._id)])) as Record<string, string>;
}

async function post(T: string, date: string, dr: string, cr: string, amount: number, origin = "manual") {
  return createPostedJournalEntry({
    tenantId: T, origin, voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date(date) },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
  } as any, null, { emitEvent: false });
}

/** Two fiscal years: paise fractions, IST-midnight edges, inventory, a loan, tax, depreciation, a year-end closing journal. */
async function seed(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  await post(T, "2025-06-10T06:00:00Z", a["110210"], a["310110"], 100_000);
  await post(T, "2025-09-15T06:00:00Z", a["112110"], a["410110"], 30_000.5);
  await post(T, "2025-11-20T06:00:00Z", a["112110"], a["410110"], 7_777.77);
  await post(T, "2026-01-10T06:00:00Z", a["610310"], a["110210"], 5_000.25);
  await post(T, "2026-03-31T06:30:00Z", a["410110"], a["310110"], 123.45, "year_end_close"); // P&L leaves it out, BS keeps it
  await post(T, "2026-03-31T18:30:00Z", a["110110"], a["420110"], 10.01); // 00:00 IST on 1 April
  await post(T, "2026-04-15T06:00:00Z", a["112110"], a["410110"], 1_234.67);
  await post(T, "2026-05-05T06:00:00Z", a["610310"], a["210110"], 2_500);
  await post(T, "2026-05-08T06:00:00Z", a["114110"], a["210110"], 3_300.33);
  await post(T, "2026-05-10T06:00:00Z", a["110210"], a["112110"], 20_000.33);
  await post(T, "2026-05-20T06:00:00Z", a["120110"], a["110210"], 40_000);
  await post(T, "2026-06-25T06:00:00Z", a["110210"], a["220110"], 25_000);
  await post(T, "2026-06-28T06:00:00Z", a["910110"], a["214110"], 1_000);
  await post(T, "2026-06-30T06:00:00Z", a["810110"], a["120111"], 666.67);
  await post(T, "2026-06-30T07:00:00Z", a["820110"], a["110210"], 300.1);
  await post(T, "2026-10-31T20:00:00Z", a["112110"], a["410110"], 999.99); // 01:30 IST on 1 November
  await post(T, "2026-11-30T18:29:59Z", a["610310"], a["110110"], 0.07); // 23:59:59 IST on 30 November
  return a;
}

const FROM = "2025-04-01";
const TO = "2026-11-30";
const q = (metric: SeriesQuery["metric"], extra: Partial<SeriesQuery> = {}): SeriesQuery => ({ metric, from: FROM, to: TO, grain: "month", compare: "none", ...extra });
const minor = (v: number | null | undefined) => (v === null || v === undefined ? v : Math.round(v * 100));

async function statementCols(T: string, type: StatementType, rows: string[]) {
  const s = await buildStatement({ tenantId: T, type, from: FROM, to: TO, columns: "month" });
  return Object.fromEntries(rows.map((id) => [id, s.columns.map((_, i) => s.rows.find((r) => r.id === id)?.cells[i].amountMinor ?? 0)]));
}

const asSession = (tenantId: string | null, role = "finance") =>
  vi.mocked(auth).mockResolvedValue((tenantId ? { user: { id: USER, tenantId, role } } : null) as any);

describe.skipIf(!run)("CH-01..03 metrics service (ledger tie-out, D13 parity, IST buckets, auth)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init()]);
    await clean();
    await seed(TF, true);
    await seed(TU, false);
    await Organization.create({ name: TE, subdomain: TE, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } });
  }, 180_000);

  afterAll(async () => {
    await clean();
    await mongoose.connection.close();
  });

  it("AC-CH-01a / AC-CH-02b: every monthly bucket equals the P&L, balance sheet and cash flow rows to the paisa, on both D13 paths", async () => {
    for (const T of [TF, TU]) {
      const [rev, exp, net, cash, cf, cr, qr, opex] = await computeSeries(T, [
        q("fin.revenue"), q("fin.expense"), q("fin.net_income"), q("fin.cash_balance"), q("fin.cash_flow"),
        q("fin.current_ratio"), q("fin.quick_ratio"), q("fin.opex_by_account"),
      ]);
      expect(rev.stamp.source).toBe(T === TF ? "ledger_store" : "posted_journals");
      const pl = await statementCols(T, "pl", ["pl.total_income", "pl.total_expenses", "pl.profit_for_the_period"]);
      const bs = await statementCols(T, "bs", ["bs.line.cash_and_cash_equivalents", "bs.group.current_assets.total", "bs.group.current_liabilities.total", "bs.line.inventories"]);
      const cfs = await statementCols(T, "cf", ["cf.net_change", "cf.opening_cash", "cf.closing_cash"]);
      expect(rev.buckets).toHaveLength(20);
      expect(rev.buckets.map((b) => minor(b.value))).toEqual(pl["pl.total_income"]);
      expect(exp.buckets.map((b) => minor(b.value))).toEqual(pl["pl.total_expenses"]);
      expect(net.buckets.map((b) => minor(b.value))).toEqual(pl["pl.profit_for_the_period"]);
      expect(cash.buckets.map((b) => minor(b.value))).toEqual(bs["bs.line.cash_and_cash_equivalents"]);
      expect(cf.buckets.map((b) => minor(b.value))).toEqual(cfs["cf.net_change"]);
      expect(cf.buckets.map((b) => minor(b.series?.closing))).toEqual(cfs["cf.closing_cash"]);
      const ratio = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 10_000) / 10_000);
      const ca = bs["bs.group.current_assets.total"], cl = bs["bs.group.current_liabilities.total"], inv = bs["bs.line.inventories"];
      expect(cr.buckets.map((b) => b.value)).toEqual(ca.map((x, i) => ratio(x, cl[i])));
      expect(qr.buckets.map((b) => b.value)).toEqual(ca.map((x, i) => ratio(x - inv[i], cl[i])));
      expect(cr.buckets[0].value).toBeNull(); // no current liabilities yet: "--", never a number
      expect(inv.some((x) => x !== 0)).toBe(true); // quick ratio really subtracts inventory
      for (const b of opex.buckets) expect(minor(Object.values(b.series ?? {}).reduce((a: number, v) => a + (v ?? 0), 0))).toBe(minor(b.value));
      // AC-CH-03d: the reconciliation stamp is 0 for every ledger metric that names a statement line.
      for (const r of [rev, exp, net, cash, cf, opex]) {
        expect(r.stamp.reconciles?.diff, r.metric).toBe(0);
        expect(r.state, r.metric).toBe("ok");
        expect(chartSeriesResponseSchema.safeParse(r).success).toBe(true);
      }
      // Whole-range totals equal a one-column statement (an independent read through getAccountBalances).
      const whole = await buildStatement({ tenantId: T, type: "pl", from: FROM, to: TO });
      expect(minor(rev.total)).toBe(whole.rows.find((r) => r.id === "pl.total_income")!.cells[0].amountMinor);
    }
  }, 120_000);

  it("D13: the ledger store and posted journals give identical series", async () => {
    const qs = [q("fin.revenue", { compare: "prev_year" }), q("fin.cash_balance"), q("fin.cash_flow", { grain: "quarter" }), q("fin.opex_by_account", { grain: "fy" })];
    const strip = (r: any) => ({ ...r, stamp: { ...r.stamp, ledgerSeq: 0, computedAt: "", source: "" } });
    const [f, u] = await Promise.all([computeSeries(TF, qs), computeSeries(TU, qs)]);
    expect(u.map(strip)).toEqual(f.map(strip));
  });

  it("AC-CH-03b: a posting at 01:30 IST on 1 November lands in November (and day buckets are IST days)", async () => {
    const [m] = await computeSeries(TF, [q("fin.revenue", { from: "2026-10-01", to: "2026-11-30" })]);
    expect(m.buckets.map((b) => [b.start, b.value])).toEqual([["2026-10-01", 0], ["2026-11-01", 999.99]]);
    const [d] = await computeSeries(TU, [q("fin.revenue", { from: "2026-10-31", to: "2026-11-01", grain: "day" })]);
    expect(d.buckets.map((b) => [b.start, b.value])).toEqual([["2026-10-31", 0], ["2026-11-01", 999.99]]);
    expect(d.timeZone).toBe("Asia/Kolkata");
  });

  it("zero-filled contiguous buckets, prior-year compare aligned bucket for bucket, empty state with no postings", async () => {
    const [r] = await computeSeries(TF, [q("fin.revenue", { from: "2026-09-01", to: "2026-11-30", compare: "prev_year" })]);
    expect(r.buckets.map((b) => [b.start, b.end, b.value, b.compare, b.compareStart])).toEqual([
      ["2026-09-01", "2026-09-30", 0, 30_000.5, "2025-09-01"],
      ["2026-10-01", "2026-10-31", 0, 0, "2025-10-01"],
      ["2026-11-01", "2026-11-30", 999.99, 7_777.77, "2025-11-01"],
    ]);
    const [e, c] = await computeSeries(TE, [q("fin.revenue"), q("fin.current_ratio")]);
    expect([e.state, e.total, e.buckets.length]).toEqual(["empty", 0, 20]);
    expect([c.state, c.total]).toEqual(["empty", null]);
  });

  it("AC-CH-01c: one call for eight series runs 2 aggregations (movements + ledger revision)", async () => {
    const spies = [JournalLine, JournalEntry, LedgerBalance].map((M) => vi.spyOn(M, "aggregate"));
    await computeSeries(TF, [q("fin.revenue"), q("fin.expense"), q("fin.net_income"), q("fin.cash_balance"), q("fin.cash_flow"), q("fin.current_ratio"), q("fin.quick_ratio"), q("fin.opex_by_account")]);
    expect(spies.reduce((a, s) => a + s.mock.calls.length, 0)).toBe(2);
    spies.forEach((s) => s.mockRestore());
  });

  it("CH-06 (AC-CH-06a/b): the Finance home batch for November 2026 equals the P&L and BS; a revenue bar's drill link opens a P&L whose total income is the bar", async () => {
    const home = (metric: SeriesQuery["metric"]) => q(metric, { from: "2025-12-01", to: "2026-11-30", compare: "prev_period" });
    for (const T of [TF, TU]) {
      const [rev, exp, net, cash] = await computeSeries(T, [home("fin.revenue"), home("fin.expense"), home("fin.net_income"), home("fin.cash_balance")]);
      const [nov, oct, bsNov] = await Promise.all([
        buildStatement({ tenantId: T, type: "pl", from: "2026-11-01", to: "2026-11-30" }),
        buildStatement({ tenantId: T, type: "pl", from: "2026-10-01", to: "2026-10-31" }),
        buildStatement({ tenantId: T, type: "bs", from: "2026-04-01", to: "2026-11-30" }),
      ]);
      const cell = (s: any, id: string) => s.rows.find((r: any) => r.id === id)?.cells[0].amountMinor ?? 0;
      const kpi = (r: any) => r.buckets.at(-1);
      expect([minor(kpi(rev).value), minor(kpi(rev).compare), kpi(rev).compareStart]).toEqual([cell(nov, "pl.total_income"), cell(oct, "pl.total_income"), "2026-10-01"]);
      expect(minor(kpi(exp).value)).toBe(cell(nov, "pl.total_expenses"));
      expect(minor(kpi(net).value)).toBe(cell(nov, "pl.profit_for_the_period"));
      expect(minor(kpi(cash).value)).toBe(cell(bsNov, "bs.line.cash_and_cash_equivalents"));
      // AC-CH-06b: the drill link carries the bar's own dates.
      const url = new URL(plDrill(kpi(rev)), "http://x");
      const drilled = await buildStatement({ tenantId: T, type: "pl", from: url.searchParams.get("from")!, to: url.searchParams.get("to")! });
      expect(minor(kpi(rev).value)).toBe(cell(drilled, "pl.total_income"));
    }
  });

  it("routes: 401 without a session, 403 without a finance role, 400 unknown metric or bad range, 501 planned metric; tenant comes from the session", async () => {
    const url = (p: string) => makeRequest(`http://localhost/api/analytics/v1/series?${p}`);
    asSession(null);
    expect((await seriesGET(url("metric=fin.revenue&from=2026-11-01&to=2026-11-30"))).status).toBe(401);
    asSession(TF, "sales");
    expect((await seriesGET(url("metric=fin.revenue&from=2026-11-01&to=2026-11-30"))).status).toBe(403);
    asSession(TF, "finance");
    const unknown = await seriesGET(url("metric=fin.magic&from=2026-11-01&to=2026-11-30"));
    expect([unknown.status, (await unknown.json()).error]).toEqual([400, "UNKNOWN_METRIC"]);
    expect((await seriesGET(url("metric=fin.revenue&from=2026-12-01&to=2026-11-30"))).status).toBe(400);
    expect((await seriesGET(url("metric=fin.revenue&from=2026-11-01&to=2026-11-30&tenantId=x"))).status).toBe(400); // strict: no tenant from the client
    expect((await seriesGET(url("metric=mfg.wip_value&from=2026-11-01&to=2026-11-30"))).status).toBe(403); // a finance user has no manufacturing scope
    asSession(TF, "admin");
    expect((await seriesGET(url("metric=mfg.wip_value&from=2026-11-01&to=2026-11-30"))).status).toBe(501);
    const ok = await seriesGET(url("metric=fin.revenue&from=2026-11-01&to=2026-11-30"));
    expect([ok.status, (await ok.json()).total]).toEqual([200, 999.99]);

    const body = (tenant: string) => makeRequest("http://localhost/api/analytics/v1/batch", {
      method: "POST", body: JSON.stringify({ series: [{ metric: "fin.revenue", from: "2026-11-01", to: "2026-11-30" }, { metric: "fin.cash_balance", from: "2026-11-01", to: "2026-11-30" }] }),
    });
    asSession(TE, "finance"); // another tenant's postings never show up
    const res = await batchPOST(body(TE));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.series.map((s: any) => [s.metric, s.total, s.state])).toEqual([["fin.revenue", 0, "empty"], ["fin.cash_balance", 0, "empty"]]);
    const tooMany = makeRequest("http://localhost/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series: Array(13).fill({ metric: "fin.revenue", from: "2026-11-01", to: "2026-11-30" }) }) });
    expect((await batchPOST(tooMany)).status).toBe(400);
  });
});
