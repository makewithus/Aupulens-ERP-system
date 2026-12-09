/**
 * ACC-14 + COA-07 (owner decisions D15): statement xlsx export with real formulas that tie to the engine, drill and
 * ledger exports (10,000-line cap), account ledger with running balance, "flagged only", F19 (no -0), routes'
 * auth and tenant isolation. DB: disposable local replica set only.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import ExcelJS from "exceljs";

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
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { periodForDate } from "@/lib/accounting/ledgerStore";
import { buildStatement, type StatementType } from "@/lib/accounting/statements/engine";
import { accountLedger, drillCell } from "@/lib/accounting/statements/drill";
import { statementToXlsx } from "@/lib/accounting/statements/xlsx";
import { GET as statementGET } from "@/app/api/finance/statements/[type]/route";
import { GET as exportGET } from "@/app/api/finance/statements/[type]/export/route";
import { GET as drillExportGET } from "@/app/api/finance/statements/drill/export/route";
import { GET as ledgerGET } from "@/app/api/finance/accounting/accounts/[id]/ledger/route";
import { GET as balancesGET } from "@/app/api/finance/accounting/accounts/balances/route";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-acc14-flagged"; // cut over (D13)
const TU = "t-acc14-legacy"; // posted journals
const TB = "t-acc14-big"; // 10,000-line cap
const TENANTS = [TF, TU, TB];
const USER = new mongoose.Types.ObjectId().toString();
const as = (T: string) => vi.mocked(auth).mockResolvedValue(mockSession(T, USER));

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), Organization.deleteMany({ subdomain: { $in: TENANTS } }),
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
  } as any, null, { emitEvent: false }) as Promise<any>;
}

/** The ACC-12/13 fixture: two fiscal years, paise fractions, an IST-midnight entry, PPE + depreciation, tax, OCI. */
async function seed(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  await post(T, "2025-06-10T06:00:00Z", a["110210"], a["310110"], 100_000);
  await post(T, "2025-09-15T06:00:00Z", a["112110"], a["410110"], 30_000.5);
  await post(T, "2026-01-10T06:00:00Z", a["610310"], a["110210"], 5_000.25);
  await post(T, "2026-03-31T18:30:00Z", a["110110"], a["420110"], 10.01);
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

const body = async (res: Response) => Buffer.from(await res.arrayBuffer());
async function workbook(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  return wb.worksheets[0];
}

/** Evaluates the formulas the exporter writes (SUM, SUMIF >0 / <0, + and -, IF/ABS for %) from the stored numbers. */
function evaluator(ws: ExcelJS.Worksheet) {
  const memo = new Map<string, number | string>();
  const cellValue = (addr: string): number | string => {
    if (memo.has(addr)) return memo.get(addr)!;
    const v: any = ws.getCell(addr).value;
    const out = v === null || v === undefined ? 0 : typeof v === "number" ? v : v.formula !== undefined ? expr(v.formula) : Number(v) || 0;
    memo.set(addr, out);
    return out;
  };
  const num = (addr: string) => Number(cellValue(addr)) || 0;
  const range = (a: string) => {
    const m = a.match(/^([A-Z]+)(\d+)(?::\1(\d+))?$/);
    if (!m) throw new Error(`range ${a}`);
    const out: number[] = [];
    for (let r = Number(m[2]); r <= Number(m[3] ?? m[2]); r++) out.push(num(`${m[1]}${r}`));
    return out;
  };
  const expr = (f: string): number | string => {
    const ifm = f.match(/^IF\((\w+)=0,"",\((\w+)-(\w+)\)\/ABS\((\w+)\)\)$/);
    if (ifm) return num(ifm[1]) === 0 ? "" : (num(ifm[2]) - num(ifm[3])) / Math.abs(num(ifm[4]));
    let s = f.replace(/SUMIF\(([A-Z]+\d+(?::[A-Z]+\d+)?),"([<>])0"\)/g, (_m, rg, op) => `(${range(rg).filter((x) => (op === ">" ? x > 0 : x < 0)).reduce((a, b) => a + b, 0)})`);
    s = s.replace(/SUM\(([^)]*)\)/g, (_m, args: string) => `(${args.split(",").flatMap(range).reduce((a, b) => a + b, 0)})`);
    s = s.replace(/[A-Z]+\d+/g, (ref) => `(${num(ref)})`);
    if (!/^[\d\s().+\-e]*$/.test(s)) throw new Error(`unexpected formula ${f} → ${s}`);
    return Function(`return (${s})`)() as number;
  };
  return cellValue;
}

/**
 * Every money cell of the sheet equals the engine's figure. Returns the rows that should be formulas (a formula
 * row, a row with children, any variance cell) but hold a pasted value instead.
 */
function assertTiesOut(ws: ExcelJS.Worksheet, s: Awaited<ReturnType<typeof buildStatement>>) {
  const value = evaluator(ws);
  const notFormula: string[] = [];
  s.rows.forEach((r, ri) => {
    const parent = Boolean(s.rows[ri + 1] && s.rows[ri + 1].level > r.level);
    s.columns.forEach((c, ci) => {
      const addr = `${ws.getColumn(ci + 2).letter}${6 + ri}`;
      const raw: any = ws.getCell(addr).value;
      const isFormula = Boolean(raw && typeof raw === "object" && "formula" in raw);
      if (!isFormula && (r.formula || parent || c.kind.startsWith("variance"))) notFormula.push(`${r.id}@${c.id}`);
      const got = value(addr);
      if (c.kind === "variance_pct") {
        const want = r.cells[ci].amount;
        expect({ row: r.id, col: c.id, v: want === null ? "" : Math.round(Number(got) * 10_000) }).toEqual({ row: r.id, col: c.id, v: want === null ? "" : Math.round(want * 100) });
      } else {
        expect({ row: r.id, col: c.id, paise: Math.round(Number(got) * 100) + 0 } /* Excel sums floats; -0 from noise */).toEqual({ row: r.id, col: c.id, paise: r.cells[ci].amountMinor });
      }
    });
  });
  return notFormula;
}

describe.skipIf(!run)("ACC-14 + COA-07 statement UI backend", () => {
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

  it("xlsx: every statement, with comparatives and monthly columns, ties to the engine through real formulas", async () => {
    const reqs: Array<{ type: StatementType; from: string; to: string; columns?: "month"; compare?: "prior_year" | "prior_period" }> = [
      { type: "pl", from: "2026-04-01", to: "2026-06-30", columns: "month", compare: "prior_year" },
      { type: "bs", from: "2026-06-30", to: "2026-06-30", compare: "prior_year" },
      { type: "cf", from: "2026-04-01", to: "2026-06-30", compare: "prior_period" },
      { type: "tb", from: "2026-06-30", to: "2026-06-30" },
    ];
    for (const T of [TF, TU]) {
      for (const req of reqs) {
        const s = await buildStatement({ tenantId: T, ...req });
        const ws = await workbook(Buffer.from(await statementToXlsx(s, { showCodes: true })));
        // Every subtotal/total (and every variance) is a formula, not a pasted value.
        expect({ T, type: req.type, notFormula: assertTiesOut(ws, s) }).toEqual({ T, type: req.type, notFormula: [] });
        expect(String(ws.getCell("A3").value)).toContain(`ledger revision ${s.stamp.ledgerRevision}`);
      }
    }
    // Spot checks on the formula text.
    const pl = await buildStatement({ tenantId: TF, type: "pl", from: "2026-04-01", to: "2026-06-30" });
    const ws = await workbook(Buffer.from(await statementToXlsx(pl)));
    const at = (id: string) => (ws.getCell(`B${6 + pl.rows.findIndex((r) => r.id === id)}`).value as any).formula;
    expect(at("pl.profit_before_exceptional_and_tax")).toMatch(/^B\d+-B\d+$/);
    expect(at("pl.total_income")).toMatch(/^B\d+$/);
    const tb = await buildStatement({ tenantId: TF, type: "tb", from: "2026-06-30", to: "2026-06-30" });
    const wt = await workbook(Buffer.from(await statementToXlsx(tb)));
    expect((wt.getCell(`B${6 + tb.rows.findIndex((r) => r.id === "tb.total_debit")}`).value as any).formula).toMatch(/^SUMIF\(/);
  }, 120_000);

  it("F19: no statement cell or drill amount is -0", async () => {
    for (const type of ["pl", "bs", "cf", "tb"] as const) {
      const s = await buildStatement({ tenantId: TF, type, from: "2026-04-01", to: "2026-06-30", columns: "month", compare: "prior_year" });
      const negZero = s.rows.flatMap((r) => r.cells.filter((c) => Object.is(c.amountMinor, -0)).map(() => r.id));
      expect({ type, negZero }).toEqual({ type, negZero: [] });
    }
    // An income row with nothing in the month: the engine negates 0.
    const pl = await buildStatement({ tenantId: TF, type: "pl", from: "2026-06-01", to: "2026-06-30" });
    const income = pl.rows.find((r) => r.id === "pl.total_income")!;
    expect(Object.is(income.cells[0].amountMinor, 0)).toBe(true);
  });

  it("export routes: statement, drill levels L1/L2/L3 and the account ledger; 401 without a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    const bare = [
      exportGET(makeRequest("http://x/api/finance/statements/pl/export"), { params: Promise.resolve({ type: "pl" }) }),
      drillExportGET(makeRequest("http://x/api/finance/statements/drill/export?level=accounts&cellKey=x")),
      ledgerGET(makeRequest(`http://x/api/finance/accounting/accounts/${a["110210"]}/ledger`), { params: Promise.resolve({ id: a["110210"] }) }),
    ];
    for (const res of await Promise.all(bare)) expect(res.status).toBe(401);

    as(TF);
    const q = "from=2026-04-01&to=2026-06-30&columns=month";
    const res = await exportGET(makeRequest(`http://x/api/finance/statements/pl/export?${q}`), { params: Promise.resolve({ type: "pl" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("spreadsheetml");
    const json = await (await statementGET(makeRequest(`http://x/api/finance/statements/pl?${q}`), { params: Promise.resolve({ type: "pl" }) })).json();
    assertTiesOut(await workbook(await body(res)), json);
    expect((await exportGET(makeRequest("http://x/api/finance/statements/zz/export"), { params: Promise.resolve({ type: "zz" }) })).status).toBe(404);

    const row = json.rows.find((r: any) => r.id === "pl.total_expenses");
    const cellKey = row.cells[1].cellKey; // May: the rent bill
    const l1 = await drillExportGET(makeRequest(`http://x/api/finance/statements/drill/export?level=accounts&cellKey=${cellKey}`));
    expect(l1.status).toBe(200);
    const l1ws = await workbook(await body(l1));
    const l1d: any = await drillCell(TF, cellKey, undefined, { level: "accounts" });
    expect(l1ws.rowCount).toBe(4 + l1d.groups.length + 1); // title, stamp, blank, header, groups, total
    const rent = l1d.groups.find((g: any) => g.accountCode === "610310");
    const l2 = await drillExportGET(makeRequest(`http://x/api/finance/statements/drill/export?level=lines&cellKey=${cellKey}&accountId=${rent.accountId}`));
    expect(l2.status).toBe(200);
    const l2ws = await workbook(await body(l2));
    expect(l2ws.getCell("F5").value).toBe(2500); // the May rent bill, debit
    const journalId = String((await JournalEntry.findOne({ tenantId: TF, "lineIds.accountId": new mongoose.Types.ObjectId(a["210110"]) }).lean<any>())._id);
    const l3 = await drillExportGET(makeRequest(`http://x/api/finance/statements/drill/export?level=journal&journalId=${journalId}`));
    expect(l3.status).toBe(200);
    expect((await drillExportGET(makeRequest("http://x/api/finance/statements/drill/export?level=nope&cellKey=x"))).status).toBe(400);
  });

  it("COA-07 account ledger: opening, running balance, paging with startBalanceMinor, same on both sources; tenant isolation", async () => {
    for (const [T, ids] of [[TF, a], [TU, u]] as const) {
      const full = await accountLedger(T, ids["110210"], { from: "2026-04-01", to: "2026-06-30" });
      expect(full.openingMinor).toBe(10_000_000 - 500_025);
      expect(full.lines.map((l) => l.date)).toEqual(["2026-05-10", "2026-05-20", "2026-06-25", "2026-06-30"]);
      expect(full.lines.at(-1)!.balanceMinor).toBe(full.closingMinor);
      const bal = await getAccountBalances(T, { from: "2026-04-01", to: "2026-06-30" });
      expect(full.closingMinor).toBe(bal.accounts.find((r) => r.id === ids["110210"])!.closingMinor); // CT-07

      const p1 = await accountLedger(T, ids["110210"], { from: "2026-04-01", to: "2026-06-30", limit: 3 });
      expect(p1.nextCursor).toBeTruthy();
      const p2 = await accountLedger(T, ids["110210"], { from: "2026-04-01", to: "2026-06-30", limit: 3, cursor: p1.nextCursor!, startBalanceMinor: p1.lines.at(-1)!.balanceMinor });
      expect([...p1.lines, ...p2.lines].map((l) => l.balanceMinor)).toEqual(full.lines.map((l) => l.balanceMinor));
      await expect(accountLedger(T, ids["110210"], { from: "2026-04-01", to: "2026-06-30", limit: 3, cursor: p1.nextCursor! })).rejects.toMatchObject({ status: 400 });
    }

    as(TU);
    // Another tenant's account id → 404, never its lines.
    const res = await ledgerGET(makeRequest(`http://x/api/finance/accounting/accounts/${a["110210"]}/ledger`), { params: Promise.resolve({ id: a["110210"] }) });
    expect(res.status).toBe(404);
    const own = await ledgerGET(makeRequest(`http://x/api/finance/accounting/accounts/${u["110210"]}/ledger?from=2026-04-01&to=2026-06-30`), { params: Promise.resolve({ id: u["110210"] }) });
    expect(own.status).toBe(200);
    expect((await own.json()).lines).toHaveLength(4);
    expect((await ledgerGET(makeRequest(`http://x/api/finance/accounting/accounts/${u["110210"]}/ledger?from=2026-07-01&to=2026-04-01`), { params: Promise.resolve({ id: u["110210"] }) })).status).toBe(400);
  });

  it("flagged only (D15.5): uncleared rule flag naming the account, or a balance opposite to its class", async () => {
    // Expense in credit: rent refunded beyond what was spent in the FY.
    await post(TU, "2026-06-29T06:00:00Z", u["110110"], u["610310"], 9_000);
    // An open rule flag on Bank, and a cleared one on Receivables (raw write: the guard owns this field in the app).
    const j = await post(TU, "2026-06-29T07:00:00Z", u["110210"], u["410110"], 1);
    await mongoose.connection.collection("journalentries").updateOne({ _id: j._id, tenantId: TU }, {
      $set: { ruleFlags: [
        { rule: "S-01", line: 1, accountId: u["110210"], message: "unusual" },
        { rule: "S-04", line: 2, accountId: u["112110"], message: "cleared", clearedBy: new mongoose.Types.ObjectId(), clearedAt: new Date(), reason: "ok" },
      ] },
    });
    const r = await getAccountBalances(TU, { from: "2026-04-01", to: "2026-06-30", flaggedOnly: true });
    const flagged = Object.fromEntries(r.accounts.map((x) => [x.code, x.flags]));
    expect(flagged["610310"]).toContain("OPPOSITE_BALANCE"); // the guard (observe mode) also flags the refund itself
    expect(flagged["110210"]).toContain("OPEN_RULE_FLAG:S-01");
    expect(flagged["112110"] ?? []).not.toContain("OPEN_RULE_FLAG:S-04"); // cleared
    expect(r.accounts.every((x) => (x.flags?.length ?? 0) > 0)).toBe(true);
    // Totals still cover every account (the filter only narrows the rows).
    const all = await getAccountBalances(TU, { from: "2026-04-01", to: "2026-06-30" });
    expect(r.totals).toEqual(all.totals);
    expect(all.accounts[0].flags).toBeUndefined(); // statements and other callers pay no extra query

    as(TU);
    const res = await balancesGET(makeRequest("http://x/api/finance/accounting/accounts/balances?from=2026-04-01&to=2026-06-30&flaggedOnly=1"));
    expect((await res.json()).accounts.map((x: any) => x.code).sort()).toEqual(r.accounts.map((x) => x.code).sort());
  });

  it("D15.2: a drill or ledger export holds at most 10,000 lines and says it was cut", { timeout: 120_000 }, async () => {
    const b = await chart(TB, true);
    const acc = new mongoose.Types.ObjectId(b["610310"]);
    const base = Date.UTC(2026, 3, 1, 6);
    const docs = Array.from({ length: 10_005 }, (_, i) => {
      const accountingDate = new Date(base + (i % 60) * 86_400_000);
      return {
        tenantId: TB, entityId: null, journalId: new mongoose.Types.ObjectId(), lineIndex: 0, journalNumber: `GEN/2026-27/${i + 1}`,
        voucherType: "journal", origin: "manual", accountingDate, fiscalYear: "2026-27", period: periodForDate(accountingDate),
        accountId: acc, accountCode: "610310", accountClass: "operating_expense", internalGroup: "EXPENSE", partyId: null, partyType: null,
        currency: "INR", debitMinor: 100, creditMinor: 0, netMinor: 100, dimensions: {}, dimsKey: "default", sourceDocument: null, sourceId: null,
        label: "cap probe", taxId: null, postedAt: accountingDate,
      };
    });
    await JournalLine.collection.insertMany(docs, { ordered: false });
    as(TB);
    const res = await ledgerGET(makeRequest(`http://x/api/finance/accounting/accounts/${b["610310"]}/ledger?from=2026-04-01&to=2026-06-30&format=xlsx`), { params: Promise.resolve({ id: b["610310"] }) });
    expect(res.status).toBe(200);
    const ws = await workbook(await body(res));
    expect(String(ws.getCell("A2").value)).toContain("TRUNCATED");
    expect(ws.getCell(`A${4 + 10_000 + 1}`).value).toBe("Total"); // header row 4, 10,000 lines, then the total
    expect(ws.getCell(`H${4 + 10_000}`).value).toBe(10_000); // running balance in rupees after 10,000 × ₹1
    // The JSON page stays capped at 200 whatever the caller asks.
    const page = await accountLedger(TB, b["610310"], { from: "2026-04-01", to: "2026-06-30", limit: 50_000 });
    expect(page.lines).toHaveLength(200);
  });
});
