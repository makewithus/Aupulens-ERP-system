import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Budget from "@/models/finance/Budget";
import Counter from "@/models/shared/Counter";
import Expense from "@/models/finance/Expense";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import Payroll from "@/models/hr/Payroll";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement, decodeCellKey, encodeCellKey, type Statement, type StatementType } from "@/lib/accounting/statements/engine";
import { drillCell, getJournalView, getSourceView, ledgerLinesFilter } from "@/lib/accounting/statements/drill";
import { businessDayRange } from "@/lib/accounting/reportDate";
import { GET as cellsGET } from "@/app/api/finance/statements/[type]/cells/[cellKey]/route";
import { GET as drillGET } from "@/app/api/finance/statements/drill/route";
import { GET as journalGET } from "@/app/api/finance/journals/[id]/route";
import { GET as sourceGET } from "@/app/api/finance/sources/[originType]/[id]/route";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-acc13-flagged"; // cut over (D13): drills journal_lines
const TU = "t-acc13-legacy"; // not cut over: drills posted journals
const TD = "t-acc13-dims";
const TENANTS = [TF, TU, TD];
const USER = new mongoose.Types.ObjectId().toString();

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Budget.deleteMany(q), Counter.deleteMany(q), Expense.collection.deleteMany(q),
    JournalEntry.deleteMany(q), JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), Payroll.collection.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function chart(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  const accts = await Account.find({ tenantId: T }).lean<any[]>();
  return Object.fromEntries(accts.map((a) => [a.code, String(a._id)])) as Record<string, string>;
}

async function post(T: string, date: string, dr: string, cr: string, amount: number, extra: Record<string, unknown> = {}) {
  return createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date(date) },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
    ...extra,
  } as any, null, { emitEvent: false }) as Promise<any>;
}

/** The ACC-12 fixture: two fiscal years, paise fractions, an IST-midnight entry, PPE + depreciation, tax, OCI. */
async function seed(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  await post(T, "2025-06-10T06:00:00Z", a["110210"], a["310110"], 100_000);
  await post(T, "2025-09-15T06:00:00Z", a["112110"], a["410110"], 30_000.5);
  await post(T, "2026-01-10T06:00:00Z", a["610310"], a["110210"], 5_000.25);
  await post(T, "2026-03-31T18:30:00Z", a["110110"], a["420110"], 10.01); // 00:00 IST on 1 April
  await post(T, "2026-04-15T06:00:00Z", a["112110"], a["410110"], 1_234.67);
  await post(T, "2026-05-05T06:00:00Z", a["610310"], a["210110"], 2_500);
  await post(T, "2026-05-10T06:00:00Z", a["110210"], a["112110"], 20_000.33);
  await post(T, "2026-05-20T06:00:00Z", a["120110"], a["110210"], 40_000);
  await post(T, "2026-06-25T06:00:00Z", a["110210"], a["220110"], 25_000);
  await post(T, "2026-06-28T06:00:00Z", a["910110"], a["214110"], 1_000);
  await post(T, "2026-06-30T06:00:00Z", a["810110"], a["120111"], 666.67);
  await post(T, "2026-06-30T07:00:00Z", a["820110"], a["110210"], 300.1);
  return a;
}

type Drill = Awaited<ReturnType<typeof drillCell>> & Record<string, any>;
const drill = (T: string, key: string, opts: Parameters<typeof drillCell>[3] = {}) => drillCell(T, key, undefined, opts) as Promise<Drill>;

/** All L2 lines of one account in a cell, following cursors. */
async function allLines(T: string, key: string, accountId: string, limit = 200) {
  const lines: any[] = [];
  let cursor: string | undefined;
  let first: Drill | undefined;
  do {
    const page = await drill(T, key, { level: "lines", accountId, cursor, limit });
    first ??= page;
    lines.push(...page.lines);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return { first: first as Drill, lines };
}

/** AT-27: every cell of the statement opens; L1 children sum to the cell and every account's L2 lines sum to its share. */
async function assertEveryCell(T: string, s: Statement, withLines: boolean) {
  let cells = 0;
  for (const row of s.rows) {
    for (const [i, cell] of row.cells.entries()) {
      const l1 = await drill(T, cell.cellKey);
      cells += 1;
      if (s.columns[i].kind === "variance_pct") {
        expect(l1.inputs.map((x: any) => x.label)[0]).toBe("Actual");
        continue;
      }
      expect({ row: row.id, col: i, total: l1.totalMinor, ok: l1.matchesCell }).toEqual({ row: row.id, col: i, total: (cell.amountMinor as number) + 0, ok: true }); // + 0: the engine can emit -0, which JSON prints as 0
      if (!withLines || s.columns[i].kind !== "actual") continue;
      for (const g of l1.groups) {
        const l2 = await drill(T, cell.cellKey, { level: "lines", accountId: g.accountId });
        expect({ row: row.id, acct: g.accountCode, ok: l2.matchesCell, total: l2.totalMinor }).toEqual({ row: row.id, acct: g.accountCode, ok: true, total: g.amountMinor });
      }
    }
  }
  return cells;
}

describe.skipIf(!run)("ACC-13 statement drill (AT-27)", () => {
  let a: Record<string, string>;
  let u: Record<string, string>;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init()]);
    await clean();
    a = await seed(TF, true);
    u = await seed(TU, false);
  }, 120_000);

  afterAll(async () => {
    await clean();
    await mongoose.connection.close();
  });

  it("AT-27: every P&L, balance sheet, cash flow and trial balance cell sums its L1 accounts and L2 lines to the paisa (ledger store)", async () => {
    const reqs: Array<{ type: StatementType; from: string; to: string; columns?: "month"; compare?: "prior_year" | "prior_period" }> = [
      { type: "pl", from: "2026-04-01", to: "2026-06-30", columns: "month", compare: "prior_year" },
      { type: "bs", from: "2026-06-30", to: "2026-06-30", compare: "prior_year" },
      { type: "cf", from: "2026-04-01", to: "2026-06-30", compare: "prior_period" },
      { type: "tb", from: "2026-06-30", to: "2026-06-30" },
    ];
    let cells = 0;
    for (const req of reqs) {
      const s = await buildStatement({ tenantId: TF, ...req });
      expect(s.status).toBe("OK");
      cells += await assertEveryCell(TF, s, true);
    }
    expect(cells).toBeGreaterThan(300);
  }, 300_000);

  it("AT-27 on posted journals (tenant not cut over) gives the same accounts and lines as the ledger store", async () => {
    for (const type of ["pl", "bs"] as const) {
      const req = { type, from: type === "pl" ? "2026-04-01" : "2026-06-30", to: "2026-06-30" };
      const [sf, su] = await Promise.all([buildStatement({ tenantId: TF, ...req }), buildStatement({ tenantId: TU, ...req })]);
      expect(su.stamp.source).toBe("posted_journals");
      await assertEveryCell(TU, su, true);
      // Same rows (minus account ids) → same L1 splits and same L2 lines.
      for (const id of [`${type}.${type === "pl" ? "total_expenses" : "total_assets"}`]) {
        const kf = sf.rows.find((r) => r.id === id)!.cells[0].cellKey;
        const ku = su.rows.find((r) => r.id === id)!.cells[0].cellKey;
        const [lf, lu] = await Promise.all([drill(TF, kf), drill(TU, ku)]);
        expect(lu.stamp.source).toBe("posted_journals");
        expect(lu.groups.map((g: any) => [g.accountCode, g.amountMinor])).toEqual(lf.groups.map((g: any) => [g.accountCode, g.amountMinor]));
        for (const [i, g] of lf.groups.entries()) {
          const [pf, pu] = await Promise.all([allLines(TF, kf, g.accountId), allLines(TU, ku, lu.groups[i].accountId)]);
          const strip = (l: any) => [l.date, l.journalNumber, l.debitMinor, l.creditMinor];
          expect(pu.lines.map(strip)).toEqual(pf.lines.map(strip));
          expect(pu.first.totalMinor).toBe(pf.first.totalMinor);
        }
      }
    }
  }, 120_000);

  it("special paths: retained earnings opens the P&L of unclosed years; formula rows list their inputs; IST midnight", async () => {
    const bs = await buildStatement({ tenantId: TF, type: "bs", from: "2026-06-30", to: "2026-06-30" });
    const re = await drill(TF, bs.rows.find((r) => r.id === "bs.unclosed_earlier_profit")!.cells[0].cellKey);
    expect(re.totalMinor).toBe(3_000_050 - 500_025);
    expect(re.groups.map((g: any) => [g.accountCode, g.basis])).toEqual([["410110", "opening"], ["610310", "opening"]]);
    const rev = await drill(TF, encodeCellKey({ ...decodeCellKey(bs.rows[0].cells[0].cellKey)!, r: "bs.unclosed_earlier_profit" }), { level: "lines", accountId: a["410110"] });
    expect(rev.lines.map((l: any) => [l.date, l.creditMinor])).toEqual([["2025-09-15", 3_000_050]]); // the earlier year's line, not April's

    const pl = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-06-30" });
    const profit = await drill(TF, pl.rows.find((r) => r.id === "pl.profit_for_the_period")!.cells[0].cellKey);
    expect(profit.formula).toBe("pl.profit_before_tax - pl.tax_expense");
    expect(profit.inputs.map((x: any) => [x.rowId, x.sign])).toEqual([["pl.profit_before_tax", 1], ["pl.tax_expense", -1]]);
    expect(profit.inputs.reduce((s: number, x: any) => s + x.sign * x.amountMinor, 0)).toBe(profit.cellAmountMinor);

    const other = await drill(TF, pl.rows.find((r) => r.id === "pl.line.other_income")!.cells[0].cellKey, { level: "lines", accountId: a["420110"] });
    expect(other.lines.map((l: any) => [l.date, l.creditMinor])).toEqual([["2026-04-01", 1_001]]); // 18:30 UTC on 31 March = 1 April IST
  });

  it("pagination walks every line once, groupBy sums to the total, and the page query uses the index without a sort", async () => {
    const bs = await buildStatement({ tenantId: TF, type: "bs", from: "2026-06-30", to: "2026-06-30" });
    const key = bs.rows.find((r) => r.id === `bs.acct.${a["110210"]}`)!.cells[0].cellKey;
    const whole = await drill(TF, key, { level: "lines", accountId: a["110210"], groupBy: "origin" });
    expect(whole.lines.length).toBe(4); // FY 2026-27 lines; earlier years are the opening
    expect(whole.openingMinor).toBe(10_000_000 - 500_025);
    const paged = await allLines(TF, key, a["110210"], 1);
    expect(paged.lines.map((l) => `${l.journalId}:${l.lineIndex}`)).toEqual(whole.lines.map((l: any) => `${l.journalId}:${l.lineIndex}`));
    const bsLegacy = await buildStatement({ tenantId: TU, type: "bs", from: "2026-06-30", to: "2026-06-30" });
    const pagedLegacy = await allLines(TU, bsLegacy.rows.find((r) => r.id === `bs.acct.${u["110210"]}`)!.cells[0].cellKey, u["110210"], 1);
    expect(pagedLegacy.lines.map((l) => l.netMinor)).toEqual(whole.lines.map((l: any) => l.netMinor));
    expect(whole.groups).toEqual([{ key: "manual", debitMinor: 2_000_033 + 2_500_000, creditMinor: 4_000_000 + 30_010, netMinor: 2_000_033 + 2_500_000 - 4_000_000 - 30_010, lineCount: 4 }]);
    const byDay = await drill(TF, key, { level: "lines", accountId: a["110210"], groupBy: "day" });
    expect((byDay.groups as any[]).reduce((s: number, g: any) => s + g.netMinor, 0)).toBe(whole.netMinor);

    const bounds = businessDayRange("2026-04-01", "2026-06-30")!;
    const cursor = { t: new Date("2026-05-20T06:00:00Z").getTime(), id: String(new mongoose.Types.ObjectId()), i: 0 };
    for (const c of [null, cursor]) {
      const plan = await JournalLine.find(ledgerLinesFilter(TF, a["110210"], { $gte: bounds.$gte, $lte: bounds.$lte }, {}, c)).sort({ accountingDate: 1, _id: 1 }).limit(101).explain("queryPlanner");
      const text = JSON.stringify((plan as any).queryPlanner?.winningPlan ?? plan);
      expect(text).not.toContain("COLLSCAN");
      expect(text).not.toMatch(/"stage":"SORT"/);
      expect(text).toContain("IXSCAN");
    }
  });

  it("dimension filters reach L2: a department column lists only its lines", async () => {
    const d = await chart(TD, true);
    const e1 = await post(TD, "2026-04-10T06:00:00Z", d["112110"], d["410110"], 500);
    await post(TD, "2026-05-10T06:00:00Z", d["112110"], d["410110"], 300);
    await JournalLine.updateMany({ tenantId: TD, journalId: e1._id }, { $set: { "dimensions.departmentId": "D1", dimsKey: "departmentId=D1" } });
    await LedgerBalance.updateMany({ tenantId: TD, period: "2026-04" }, { $set: { dimsKey: "departmentId=D1" } });
    const s = await buildStatement({ tenantId: TD, type: "pl", from: "2026-04-01", to: "2026-05-31", breakdown: ["department"] });
    const rev = s.rows.find((r) => r.id === "pl.line.revenue_from_operations")!;
    for (const [i, expected] of [[0, 50_000], [1, 30_000]] as const) {
      const l1 = await drill(TD, rev.cells[i].cellKey);
      expect([l1.totalMinor, l1.matchesCell]).toEqual([expected, true]);
      const l2 = await drill(TD, rev.cells[i].cellKey, { level: "lines", accountId: d["410110"] });
      expect(l2.lines.map((l: any) => l.creditMinor)).toEqual([expected]);
      expect(l2.matchesCell).toBe(true);
    }
  });

  it("budget and variance cells split by account and point at their inputs; they have no ledger lines", async () => {
    await Budget.create({
      tenantId: TF, name: "FY27", fiscalYear: "Apr 2026 - Mar 2027", period: "monthly", status: "active", createdBy: USER,
      lines: [{ accountId: a["410110"], segment: "income", amounts: [{ periodLabel: "Apr 2026", amount: 1_000 }] }],
    });
    const s = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-04-30", compare: "budget" });
    const rev = s.rows.find((r) => r.id === "pl.line.revenue_from_operations")!;
    const budget = await drill(TF, rev.cells[1].cellKey);
    expect([budget.totalMinor, budget.matchesCell, budget.groups[0].basis, budget.groups[0].linesAvailable]).toEqual([100_000, true, "budget", false]);
    const variance = await drill(TF, rev.cells[2].cellKey);
    expect([variance.totalMinor, variance.matchesCell]).toEqual([23_467, true]);
    expect(variance.inputs.map((x: any) => [x.label, x.amountMinor])).toEqual([["Actual", 123_467], ["Budget", 100_000]]);
    expect((await drill(TF, variance.inputs[0].cellKey)).totalMinor).toBe(123_467);
    const pct = await drill(TF, rev.cells[3].cellKey);
    expect([pct.cellAmount, pct.totalMinor]).toEqual([23.47, null]);
    await expect(drill(TF, rev.cells[2].cellKey, { level: "lines", accountId: a["410110"] })).rejects.toMatchObject({ status: 400, code: "NOT_LEDGER_CELL" });
    await Budget.deleteMany({ tenantId: TF });
  });

  it("L3 journal and L4 source: balanced journal with guard fields; payroll source gives totals only", async () => {
    const bs = await buildStatement({ tenantId: TF, type: "bs", from: "2026-06-30", to: "2026-06-30" });
    const key = bs.rows.find((r) => r.id === `bs.acct.${a["110210"]}`)!.cells[0].cellKey;
    const line = (await drill(TF, key, { level: "lines", accountId: a["110210"] })).lines[0];
    const j = await getJournalView(TF, line.journalId);
    expect(j).toMatchObject({ journalNumber: line.journalNumber, status: "posted", origin: "manual", balanced: true, source: null });
    expect(j.guard).toMatchObject({ mode: "observe" });
    expect(j.lines[line.lineIndex]).toMatchObject({ accountId: a["110210"], debitMinor: line.debitMinor, accountCode: "110210" });

    // Payroll run: journal points at the run; the source shows run totals, never employee lines.
    const run = await Payroll.collection.insertOne({
      tenantId: TF, payrollCode: "PR-2026-06", status: "approved",
      payrollPeriod: { month: 6, year: 2026, startDate: new Date("2026-06-01"), endDate: new Date("2026-06-30T12:00:00Z") },
      totals: { totalGross: 91_234.56, totalDeductions: 1_234.56, totalNet: 90_000, totalOvertime: 0, totalLOP: 0, currency: "INR" },
      lineItems: [{ employeeId: new mongoose.Types.ObjectId(), employeeName: "Secret Person", basicSalary: 77_777.77, grossSalary: 91_234.56, netSalary: 90_000 }],
    } as any);
    const pj = await post(TF, "2026-06-30T06:00:00Z", a["610310"], a["110210"], 90_000, { origin: "payroll", payrollRunId: run.insertedId });
    const view = await getJournalView(TF, String(pj._id));
    expect(view.source).toEqual({ originType: "payroll", sourceId: String(run.insertedId), href: `/api/finance/sources/payroll/${run.insertedId}` });
    const src = await getSourceView(TF, "payroll", String(run.insertedId));
    expect(src).toMatchObject({ sourceType: "payroll_run", number: "PR-2026-06", amountMinor: 9_000_000, employeeCount: 1, totals: { grossMinor: 9_123_456 } });
    expect(JSON.stringify(src)).not.toMatch(/Secret Person|77777|basicSalary|lineItems/);

    // Expense: found through the expense's back-reference to its journal.
    const ej = await post(TF, "2026-06-29T06:00:00Z", a["610310"], a["110210"], 250, { origin: "expenses" });
    const exp = await Expense.collection.insertOne({ tenantId: TF, description: "Taxi", category: "Travel", total: 250, expenseDate: new Date("2026-06-29T06:00:00Z"), status: "posted", journalEntryId: ej._id } as any);
    const ev = await getJournalView(TF, String(ej._id));
    expect(ev.source?.sourceId).toBe(String(exp.insertedId));
    expect(await getSourceView(TF, "expenses", String(exp.insertedId))).toMatchObject({ sourceType: "expense", description: "Taxi", amountMinor: 25_000, date: "2026-06-29" });

    // Tenant isolation at L3 and L4.
    await expect(getJournalView(TU, String(pj._id))).rejects.toMatchObject({ status: 404 });
    await expect(getSourceView(TU, "payroll", String(run.insertedId))).rejects.toMatchObject({ status: 404 });
    await expect(getSourceView(TF, "nonsense", String(run.insertedId))).rejects.toMatchObject({ status: 404, code: "UNKNOWN_ORIGIN" });
  });

  it("revisions: a newer ledger serves current figures flagged stale; another mapping version is refused", async () => {
    const pl = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-06-30" });
    const key = pl.rows.find((r) => r.id === "pl.line.revenue_from_operations")!.cells[0].cellKey;
    expect((await drill(TF, key)).stale).toBe(false);
    await post(TF, "2026-06-15T06:00:00Z", a["112110"], a["410110"], 1);
    const after = await drill(TF, key);
    expect([after.stale, after.totalMinor, after.matchesCell]).toEqual([true, 123_567, true]);
    const old = encodeCellKey({ ...decodeCellKey(key)!, map: "IN_DIV2@registry-v0" });
    await expect(drill(TF, old)).rejects.toMatchObject({ status: 409, code: "STALE_MAPPING" });
  });

  it("routes: 401, 400 bad keys, 404 unknown rows and other tenants' accounts or journals, and both drill URLs agree", async () => {
    const pl = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-06-30" });
    const key = pl.rows.find((r) => r.id === "pl.line.revenue_from_operations")!.cells[0].cellKey;
    const cells = (type: string, k: string, qs = "") => cellsGET(makeRequest(`http://localhost/api/finance/statements/${type}/cells/${k}?${qs}`), { params: Promise.resolve({ type, cellKey: k }) });

    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await cells("pl", key)).status).toBe(401);
    expect((await journalGET(makeRequest("http://localhost/api/finance/journals/x"), { params: Promise.resolve({ id: "x" }) })).status).toBe(401);

    vi.mocked(auth).mockResolvedValue(mockSession(TF, USER) as any);
    expect((await cells("pl", "garbage")).status).toBe(400);
    expect((await cells("bs", key)).status).toBe(400); // key of another statement
    const tampered = encodeCellKey({ ...decodeCellKey(key)!, from: "2026-13-01" });
    expect((await cells("pl", tampered)).status).toBe(400);
    expect((await cells("pl", encodeCellKey({ ...decodeCellKey(key)!, d: { colour: "red" } } as any))).status).toBe(400);
    expect((await cells("pl", encodeCellKey({ ...decodeCellKey(key)!, r: "pl.nope" }))).status).toBe(404);
    expect((await cells("pl", key, "level=lines")).status).toBe(400);
    expect((await cells("pl", key, `level=lines&accountId=${a["110210"]}`)).status).toBe(404); // not in this cell
    expect((await cells("pl", key, `level=lines&accountId=${a["410110"]}&cursor=zzz`)).status).toBe(400);

    const viaCells = await (await cells("pl", key)).json();
    const viaDrill = await (await drillGET(makeRequest(`http://localhost/api/finance/statements/drill?cellKey=${key}`))).json();
    expect(viaDrill).toEqual(viaCells);
    expect(viaCells).toMatchObject({ level: "accounts", matchesCell: true, total: viaCells.cellAmount, lines: [], nextCursor: null });

    // Another tenant replaying this tenant's keys or ids sees nothing of it.
    vi.mocked(auth).mockResolvedValue(mockSession(TU, USER) as any);
    const acctKey = encodeCellKey({ ...decodeCellKey(key)!, r: `pl.acct.${a["410110"]}` });
    expect((await cells("pl", acctKey)).status).toBe(404);
    const theirs = await (await cells("pl", key)).json(); // a row id is not tenant data: TU gets its own figures
    expect(theirs.groups.every((g: any) => g.accountId !== a["410110"])).toBe(true);
    const tfJournal = await JournalEntry.findOne({ tenantId: TF }).lean<any>();
    expect((await journalGET(makeRequest("http://localhost/x"), { params: Promise.resolve({ id: String(tfJournal._id) }) })).status).toBe(404);
    expect((await sourceGET(makeRequest("http://localhost/x"), { params: Promise.resolve({ originType: "sales", id: String(tfJournal._id) }) })).status).toBe(404);
  });
});
