import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Budget from "@/models/finance/Budget";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import AccountRole from "@/models/finance/AccountRole";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement, decodeCellKey, type Statement, type StatementRow } from "@/lib/accounting/statements/engine";
import { GET } from "@/app/api/finance/statements/[type]/route";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-acc12-flagged"; // cut over (D13): reads the ledger store
const TU = "t-acc12-legacy"; // not cut over: reads posted journals
const TX = "t-acc12-unclassified";
const TD = "t-acc12-dims";
const TENANTS = [TF, TU, TX, TD];
const USER = new mongoose.Types.ObjectId().toString();

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Budget.deleteMany(q), Counter.deleteMany(q),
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

async function post(T: string, date: string, dr: string, cr: string, amount: number) {
  return createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date(date) },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
  }, null, { emitEvent: false });
}

/** Two fiscal years of postings with paise fractions, an IST-midnight boundary entry and a bill to an other_expense account (CT-01). */
async function seed(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  // FY 2025-26
  await post(T, "2025-06-10T06:00:00Z", a["110210"], a["310110"], 100_000);
  await post(T, "2025-09-15T06:00:00Z", a["112110"], a["410110"], 30_000.5);
  await post(T, "2026-01-10T06:00:00Z", a["610310"], a["110210"], 5_000.25);
  // FY 2026-27
  await post(T, "2026-03-31T18:30:00Z", a["110110"], a["420110"], 10.01); // 00:00 IST on 1 April: FY 2026-27
  await post(T, "2026-04-15T06:00:00Z", a["112110"], a["410110"], 1_234.67);
  await post(T, "2026-05-05T06:00:00Z", a["610310"], a["210110"], 2_500); // CT-01: rent bill
  await post(T, "2026-05-10T06:00:00Z", a["110210"], a["112110"], 20_000.33);
  await post(T, "2026-05-20T06:00:00Z", a["120110"], a["110210"], 40_000);
  await post(T, "2026-06-25T06:00:00Z", a["110210"], a["220110"], 25_000);
  await post(T, "2026-06-28T06:00:00Z", a["910110"], a["214110"], 1_000);
  await post(T, "2026-06-30T06:00:00Z", a["810110"], a["120111"], 666.67);
  await post(T, "2026-06-30T07:00:00Z", a["820110"], a["110210"], 300.1);
  return a;
}

const row = (s: Statement, id: string) => s.rows.find((r) => r.id === id) as StatementRow;
const minor = (s: Statement, id: string, col = 0) => row(s, id)?.cells[col]?.amountMinor;
/** Rows without tenant-specific account ids, for comparing two tenants with the same postings. */
const shape = (s: Statement) => s.rows.map((r) => [r.accountCode ?? r.id, r.label, r.level, ...r.cells.map((c) => c.amountMinor)]);

describe.skipIf(!run)("ACC-12 statement engine", () => {
  let a: Record<string, string>;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init()]);
    await clean();
    a = await seed(TF, true);
    await seed(TU, false);
  }, 120_000);

  afterAll(async () => {
    await clean();
    await mongoose.connection.close();
  });

  it("P&L from the ledger store equals the P&L from posted journals to the paisa (D13), with registry lines (CT-01)", async () => {
    const req = { type: "pl" as const, from: "2026-04-01", to: "2027-03-31" };
    const flagged = await buildStatement({ tenantId: TF, ...req });
    const legacy = await buildStatement({ tenantId: TU, ...req });
    expect(flagged.stamp.source).toBe("ledger_store");
    expect(legacy.stamp.source).toBe("posted_journals");
    expect(shape(flagged)).toEqual(shape(legacy));
    expect(flagged.status).toBe("OK");

    expect(minor(flagged, "pl.line.revenue_from_operations")).toBe(123_467);
    expect(minor(flagged, "pl.line.other_income")).toBe(1_001); // the IST-midnight entry is in FY 2026-27
    expect(minor(flagged, "pl.total_income")).toBe(124_468);
    expect(minor(flagged, "pl.line.finance_costs")).toBe(30_010);
    expect(minor(flagged, "pl.line.depreciation_and_amortisation_expense")).toBe(66_667);
    expect(minor(flagged, "pl.total_expenses")).toBe(250_000 + 30_010 + 66_667);
    expect(minor(flagged, "pl.tax_expense")).toBe(100_000);
    expect(minor(flagged, "pl.profit_for_the_period")).toBe(124_468 - 346_677 - 100_000);

    // CT-01: the rent bill sits on P&L › Other expenses with no mapping.
    const other = row(flagged, "pl.line.other_expenses");
    expect(other.label).toBe("Other expenses");
    expect(row(flagged, `pl.acct.${a["610310"]}`)).toMatchObject({ label: "610310 Rent", level: 2 });
    expect(minor(flagged, `pl.acct.${a["610310"]}`)).toBe(250_000);
    expect(other.cells[0].amountMinor).toBe(250_000);
  });

  it("balance sheet balances, splits retained earnings until year-end close, and its profit equals the P&L", async () => {
    for (const T of [TF, TU]) {
      const bs = await buildStatement({ tenantId: T, type: "bs", from: "2026-06-30", to: "2026-06-30" });
      expect(bs.status).toBe("OK");
      expect(bs.validations.filter((v) => v.level === "error")).toEqual([]);
      expect(minor(bs, "bs.total_assets")).toBe(minor(bs, "bs.total_equity_and_liabilities"));
      expect(minor(bs, "bs.line.property_plant_and_equipment")).toBe(4_000_000 - 66_667); // accumulated depreciation netted
      expect(minor(bs, "bs.unclosed_earlier_profit")).toBe(3_000_050 - 500_025);
      const pl = await buildStatement({ tenantId: T, type: "pl", from: "2026-04-01", to: "2026-06-30" });
      expect(minor(bs, "bs.profit_for_the_period")).toBe(minor(pl, "pl.profit_for_the_period"));
      // ACC-12 done-when: net profit = movement in retained earnings + current-year profit (nothing closed yet).
      const last = await buildStatement({ tenantId: T, type: "bs", from: "2026-03-31", to: "2026-03-31" });
      const prevYearPl = await buildStatement({ tenantId: T, type: "pl", from: "2025-04-01", to: "2026-03-31" });
      expect(minor(last, "bs.profit_for_the_period")).toBe(minor(prevYearPl, "pl.profit_for_the_period"));
      expect(minor(bs, "bs.unclosed_earlier_profit")).toBe(
        (minor(last, "bs.unclosed_earlier_profit") ?? 0) + (minor(last, "bs.profit_for_the_period") as number),
      );
    }
  });

  it("indirect cash flow reconciles opening to closing cash and closing cash equals the balance sheet", async () => {
    const cf = await buildStatement({ tenantId: TF, type: "cf", from: "2026-04-01", to: "2026-06-30" });
    const bs = await buildStatement({ tenantId: TF, type: "bs", from: "2026-06-30", to: "2026-06-30" });
    expect(cf.status).toBe("OK");
    expect(minor(cf, "cf.opening_cash")).toBe(10_000_000 - 500_025);
    expect(minor(cf, "cf.closing_cash")).toBe(minor(bs, "bs.line.cash_and_cash_equivalents"));
    expect((minor(cf, "cf.opening_cash") as number) + (minor(cf, "cf.net_change") as number)).toBe(minor(cf, "cf.closing_cash"));
    expect(minor(cf, "cf.net_investing")).toBe(-4_000_000);
    expect(minor(cf, "cf.net_financing")).toBe(2_500_000 - 30_010);
    const legacy = await buildStatement({ tenantId: TU, type: "cf", from: "2026-04-01", to: "2026-06-30" });
    expect(shape(legacy)).toEqual(shape(cf));
  });

  it("trial balance ties to the paisa", async () => {
    const tb = await buildStatement({ tenantId: TF, type: "tb", from: "2026-06-30", to: "2026-06-30" });
    expect(tb.status).toBe("OK");
    expect(minor(tb, "tb.difference")).toBe(0);
    expect(minor(tb, "tb.total_debit")).toBe(minor(tb, "tb.total_credit"));
    expect(minor(tb, `tb.acct.${a["110210"]}`)).toBe(10_000_000 - 500_025 + 2_000_033 - 4_000_000 + 2_500_000 - 30_010);
  });

  it("columns by month with prior-year comparatives and variances; output is identical when regenerated (AC-GT-D-02)", async () => {
    const req = { tenantId: TF, type: "pl" as const, from: "2026-04-01", to: "2026-06-30", columns: "month" as const, compare: "prior_year" as const };
    const s = await buildStatement(req);
    expect(s.columns.map((c) => c.kind)).toEqual(Array(3).fill(["actual", "comparative", "variance", "variance_pct"]).flat());
    expect(s.columns.map((c) => c.label).slice(0, 2)).toEqual(["Apr 2026", "Prior year · Apr 2025"]);
    const rev = row(s, "pl.line.revenue_from_operations");
    expect(rev.cells.map((c) => c.amountMinor)).toEqual([123_467, 0, 123_467, null, 0, 0, 0, null, 0, 0, 0, null]);
    const other = row(s, "pl.line.other_expenses"); // Sep 2025 revenue is outside; rent: May 2026 only
    expect(other.cells[4].amountMinor).toBe(250_000);
    expect(JSON.stringify(await buildStatement(req))).toBe(JSON.stringify(s));
    const key = decodeCellKey(rev.cells[0].cellKey);
    expect(key).toMatchObject({ s: "pl", r: "pl.line.revenue_from_operations", from: "2026-04-01", to: "2026-04-30", k: "actual", map: "IN_DIV2@registry-v1" });
    expect(key?.rev).toMatch(/^ledger:\d+$/);
  });

  it("budget comparative reads the active budget for whole budget periods inside each column", async () => {
    await Budget.create({
      tenantId: TF, name: "FY27", fiscalYear: "Apr 2026 - Mar 2027", period: "monthly", status: "active", createdBy: USER,
      lines: [
        { accountId: a["410110"], segment: "income", amounts: [{ periodLabel: "Apr 2026", amount: 1_000 }, { periodLabel: "May 2026", amount: 500 }] },
        { accountId: a["610310"], segment: "expense", amounts: [{ periodLabel: "May 2026", amount: 2_000 }] },
      ],
    });
    const s = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-05-31", columns: "month", compare: "budget" });
    const rev = row(s, "pl.line.revenue_from_operations");
    expect(rev.cells.slice(0, 4).map((c) => c.amount)).toEqual([1_234.67, 1_000, 234.67, 23.47]);
    expect(row(s, "pl.line.other_expenses").cells.slice(4, 8).map((c) => c.amount)).toEqual([2_500, 2_000, 500, 25]);
    expect(s.columns[1]).toMatchObject({ kind: "comparative", basis: "budget", label: "Budget · Apr 2026" });
    await expect(buildStatement({ tenantId: TF, type: "bs", from: "2026-04-01", to: "2026-05-31", compare: "budget" })).rejects.toThrow(/P&L only/);
  });

  it("places unclassified accounts by inference, fails on an unmapped one, and shows Suspense as a flagged line (D14)", async () => {
    const x = await chart(TX, false);
    const now = new Date();
    const legacy = await Account.collection.insertOne({ tenantId: TX, code: "5999", name: "Old office costs", account_type: "expense", isActive: true, createdAt: now, updatedAt: now } as any);
    const rawTypeExp = await Account.collection.insertOne({ tenantId: TX, code: "6100", name: "AWS Cloud & Azure Infrastructure", type: "expense", isActive: true, createdAt: now, updatedAt: now } as any);
    const orphanType = await Account.collection.insertOne({ tenantId: TX, code: "9998", name: "Mystery", isActive: true, createdAt: now, updatedAt: now } as any);
    await post(TX, "2026-05-01T06:00:00Z", String(legacy.insertedId), x["110210"], 100);
    await post(TX, "2026-05-01T06:00:00Z", String(rawTypeExp.insertedId), x["110210"], 250);
    await post(TX, "2026-05-02T06:00:00Z", String(orphanType.insertedId), x["110210"], 50);
    await post(TX, "2026-05-03T06:00:00Z", x["110210"], x["999910"], 70);
    await post(TX, "2026-05-04T06:00:00Z", x["110210"], x["310110"], 1_000);

    const bs = await buildStatement({ tenantId: TX, type: "bs", from: "2026-05-31", to: "2026-05-31" });
    expect(bs.status).toBe("FAILED");
    expect(bs.validations.map((v) => v.code).sort()).toEqual(["INFERRED_CLASS", "SUSPENSE_BALANCE", "UNMAPPED_ACCOUNT"]);
    expect(bs.validations.find((v) => v.code === "UNMAPPED_ACCOUNT")?.accountIds).toEqual([String(orphanType.insertedId)]);
    expect(minor(bs, "bs.line.unmapped_accounts_no_class")).toBe(5_000);
    expect(minor(bs, "bs.line.suspense_must_be_cleared")).toBe(7_000); // credit balance: under current liabilities
    expect(minor(bs, "bs.total_assets")).toBe(minor(bs, "bs.total_equity_and_liabilities"));

    const pl = await buildStatement({ tenantId: TX, type: "pl", from: "2026-04-01", to: "2026-05-31" });
    expect(minor(pl, `pl.acct.${legacy.insertedId}`)).toBe(10_000); // inferred other_expense
    expect(minor(pl, `pl.acct.${rawTypeExp.insertedId}`)).toBe(25_000); // raw legacy `type: "expense"` placed on P&L, not BS
    expect(row(pl, "pl.line.other_expenses").cells[0].amountMinor).toBe(35_000);
    const tb = await buildStatement({ tenantId: TX, type: "tb", from: "2026-05-31", to: "2026-05-31" });
    expect(minor(tb, "tb.difference")).toBe(0);
    const cf = await buildStatement({ tenantId: TX, type: "cf", from: "2026-04-01", to: "2026-05-31" });
    expect(cf.validations.some((v) => v.code === "CF_NOT_RECONCILED")).toBe(false);
  });

  it("breaks columns down by a dimension and filters on one (ledger store only)", async () => {
    const d = await chart(TD, true);
    const e1 = await post(TD, "2026-04-10T06:00:00Z", d["112110"], d["410110"], 500);
    await post(TD, "2026-05-10T06:00:00Z", d["112110"], d["410110"], 300);
    // No posting path writes dimensions yet, so tag the April lines and their balance bucket directly.
    await JournalLine.updateMany({ tenantId: TD, journalId: (e1 as any)._id }, { $set: { "dimensions.departmentId": "D1", dimsKey: "departmentId=D1" } });
    await LedgerBalance.updateMany({ tenantId: TD, period: "2026-04" }, { $set: { dimsKey: "departmentId=D1" } });

    const s = await buildStatement({ tenantId: TD, type: "pl", from: "2026-04-01", to: "2026-05-31", breakdown: ["department"] });
    expect(s.columns.map((c) => c.label)).toEqual(["2026-04-01 to 2026-05-31 · department: D1", "2026-04-01 to 2026-05-31 · department: unassigned"]);
    expect(row(s, "pl.line.revenue_from_operations").cells.map((c) => c.amountMinor)).toEqual([50_000, 30_000]);
    const midMonth = await buildStatement({ tenantId: TD, type: "pl", from: "2026-04-05", to: "2026-05-31", filters: { department: "D1" } });
    expect(minor(midMonth, "pl.line.revenue_from_operations")).toBe(50_000); // journal_lines path
    const filtered = await buildStatement({ tenantId: TD, type: "pl", from: "2026-04-01", to: "2026-05-31", filters: { department: "D1" } });
    expect(minor(filtered, "pl.line.revenue_from_operations")).toBe(50_000); // ledger_balances path
    const legacy = await buildStatement({ tenantId: TU, type: "pl", from: "2026-04-01", to: "2026-05-31", filters: { department: "D1" } });
    expect(minor(legacy, "pl.total_income")).toBe(0);
  });

  it("route: auth, statement types, parameter checks and the §66.5 response shape", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await GET(makeRequest("http://localhost/api/finance/statements/pl"), { params: Promise.resolve({ type: "pl" }) })).status).toBe(401);
    vi.mocked(auth).mockResolvedValue(mockSession(TF, USER) as any);
    const call = (type: string, qs: string) => GET(makeRequest(`http://localhost/api/finance/statements/${type}?${qs}`), { params: Promise.resolve({ type }) });
    expect((await call("xx", "")).status).toBe(404);
    expect((await call("pl", "from=2026-13-01&to=2026-06-30")).status).toBe(400);
    expect((await call("pl", "from=2026-04-01&to=2026-06-30&compare=forecast")).status).toBe(400);
    expect((await call("bs", "to=2026-06-30&compare=budget")).status).toBe(400);
    expect((await call("pl", "from=2026-04-01&to=2026-06-30&breakdown=colour")).status).toBe(400);
    expect((await call("pl", "from=2026-04-01&to=2026-06-30&basis=pending")).status).toBe(400);
    const res = await call("bs", "to=2026-06-30");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.stamp).toMatchObject({ statement: "bs", source: "ledger_store", basis: "POSTED", mappingVersion: "IN_DIV2@registry-v1", from: "2026-04-01", to: "2026-06-30" });
    expect(body.rows[0]).toMatchObject({ id: "bs.assets", label: "Assets", level: 0 });
    expect(body.rows.find((r: any) => r.id === "bs.total_assets")).toMatchObject({ formula: "sum(bs.assets)" });
    expect(typeof body.rows[0].cells[0].cellKey).toBe("string");
  });
});
