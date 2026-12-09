/**
 * ACC-15 (PRD §66 AT-28..30, §67 CT-12; owner decisions D16.1–D16.7): year-end close and reopen.
 * Both D13 paths (ledger store and posted journals), statement parity (P&L/CF leave the closing journal out, BS/TB keep
 * it), INV-1..3, the closed-year posting lock, gates, roles, proprietorship close to capital, routes and tenant isolation.
 * DB: disposable local replica set only.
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
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import ActivityLog from "@/models/admin/ActivityLog";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createJournalEntry, createPostedJournalEntry, updateJournalEntry } from "@/lib/accounting/posting";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { buildStatement, type StatementType } from "@/lib/accounting/statements/engine";
import { drillCell } from "@/lib/accounting/statements/drill";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { closeFiscalYear, planYearEndClose, reopenFiscalYear, YearEndError } from "@/lib/accounting/yearEndClose";
import { GET as listGET } from "@/app/api/finance/accounting/year-end/route";
import { GET as statusGET } from "@/app/api/finance/accounting/year-end/[fy]/route";
import { POST as closePOST } from "@/app/api/finance/accounting/year-end/[fy]/close/route";
import { POST as reopenPOST } from "@/app/api/finance/accounting/year-end/[fy]/reopen/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-acc15-ledger"; // cut over (D13)
const TU = "t-acc15-legacy"; // posted journals
const TP = "t-acc15-prop"; // proprietorship (CT-12)
const TG = "t-acc15-gates";
const TENANTS = [TF, TU, TP, TG];
const USER = new mongoose.Types.ObjectId().toString();
const FY = "2025-26";
const admin = { userId: USER, userName: "Admin", userEmail: "a@example.test", userRole: "admin" };
const session = (T: string, role = "finance") => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role, name: "U", email: "u@example.test" } } as any);
const params = (fy: string) => ({ params: Promise.resolve({ fy }) });

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), FiscalYearClose.deleteMany(q), ActivityLog.deleteMany(q), Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function chart(T: string, flagged: boolean, packs: string[] = ["trading"]) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(packs as any) });
  const accts = await Account.find({ tenantId: T }).lean<any[]>();
  return Object.fromEntries(accts.map((a) => [a.code, String(a._id)])) as Record<string, string>;
}

function post(T: string, date: string, dr: string, cr: string, amount: number, status: "posted" | "draft" = "posted") {
  const input = {
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date(date) },
    lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
  } as any;
  return (status === "posted" ? createPostedJournalEntry(input, null, { emitEvent: false }) : createJournalEntry(input, null, { emitEvent: false })) as Promise<any>;
}

/** Two fiscal years: FY 2024-25 left unclosed (earlier profit), FY 2025-26 trading, FY 2026-27 activity. */
async function seed(T: string, flagged: boolean) {
  const a = await chart(T, flagged);
  await post(T, "2024-06-10T06:00:00Z", a["110210"], a["310110"], 100_000);
  await post(T, "2024-09-10T06:00:00Z", a["112110"], a["410110"], 7_000.4); // FY 2024-25 profit, never closed
  await post(T, "2025-09-15T06:00:00Z", a["112110"], a["410110"], 30_000.5);
  await post(T, "2026-01-10T06:00:00Z", a["610310"], a["110210"], 5_000.25);
  await post(T, "2026-03-31T18:00:00Z", a["110110"], a["420110"], 10.01); // 31 Mar 23:30 IST: still FY 2025-26
  await post(T, "2026-04-15T06:00:00Z", a["112110"], a["410110"], 1_234.67);
  return a;
}

const statement = (T: string, type: StatementType, from: string, to: string) => buildStatement({ tenantId: T, type, from, to });
const values = (s: Awaited<ReturnType<typeof statement>>) => s.rows.map((r) => [r.id, r.cells.map((c) => c.amountMinor)]);
const row = (s: Awaited<ReturnType<typeof statement>>, suffix: string) => s.rows.find((r) => r.id.endsWith(suffix))?.cells[0].amountMinor ?? 0;

describe.skipIf(!run)("ACC-15 year-end close (DB)", () => {
  const accts: Record<string, Record<string, string>> = {};
  beforeAll(async () => {
    await connectDB();
    await clean();
    accts[TF] = await seed(TF, true);
    accts[TU] = await seed(TU, false);
  }, 120_000);
  afterAll(async () => {
    await clean();
    await mongoose.disconnect();
  });

  it("AT-28: closes FY 2025-26 on both D13 paths; P&L/CF unchanged, BS/TB carry the close, INV-1..3 hold", async () => {
    for (const T of [TF, TU]) {
      const before = {
        pl: await statement(T, "pl", "2025-04-01", "2026-03-31"),
        cf: await statement(T, "cf", "2025-04-01", "2026-03-31"),
        bs: await statement(T, "bs", "2025-04-01", "2026-03-31"),
        bsNext: await statement(T, "bs", "2026-04-01", "2026-06-30"),
      };
      expect(row(before.bsNext, "unclosed_earlier_profit")).toBe(3_201_066); // 7,000.40 + 30,000.50 + 10.01 - 5,000.25 (in paise)

      // Years close oldest first.
      const blocked = await planYearEndClose(T, FY);
      expect(blocked.gates.map((g) => g.gate)).toEqual(["EARLIER_YEAR_NOT_CLOSED"]);
      expect(blocked.gates[0].items).toEqual([expect.objectContaining({ code: "410110", openingMinor: -700_040 })]);
      expect((await closeFiscalYear(T, "2024-25", admin)).profitMinor).toBe(700_040);

      const plan = await planYearEndClose(T, FY);
      expect(plan.gates).toEqual([]);
      expect(plan.profitMinor).toBe(2_501_026);

      const res = await closeFiscalYear(T, FY, admin);
      expect(res.status).toBe("closed");
      const je = await JournalEntry.findById(res.closingJournalId).lean<any>();
      expect(je.origin).toBe("year_end_close");
      expect(je.closingOfFY).toBe(FY);
      expect(je.header.date.toISOString()).toBe("2026-03-31T06:30:00.000Z");
      expect(je.header.name).not.toMatch(/^DRAFT\//);
      // The guard lets the close post to the classes it closes and to retained earnings (no H-05 / H-11).
      expect((je.ruleFlags ?? []).map((f: any) => f.rule)).not.toContain("H-05");
      expect((je.ruleFlags ?? []).map((f: any) => f.rule)).not.toContain("H-11");
      const dr = je.lineIds.reduce((s: number, l: any) => s + Math.round(l.debit * 100), 0);
      const cr = je.lineIds.reduce((s: number, l: any) => s + Math.round(l.credit * 100), 0);
      expect(dr).toBe(cr);
      const re = je.lineIds.find((l: any) => String(l.accountId) === accts[T]["319910"]);
      expect(Math.round(re.credit * 100)).toBe(2_501_026);

      const after = {
        pl: await statement(T, "pl", "2025-04-01", "2026-03-31"),
        cf: await statement(T, "cf", "2025-04-01", "2026-03-31"),
        bs: await statement(T, "bs", "2025-04-01", "2026-03-31"),
        bsNext: await statement(T, "bs", "2026-04-01", "2026-06-30"),
        tb: await statement(T, "tb", "2025-04-01", "2026-03-31"),
      };
      expect(values(after.pl)).toEqual(values(before.pl));
      expect(values(after.cf)).toEqual(values(before.cf));
      expect(row(after.pl, "profit_for_the_period")).toBe(2_501_026);
      // BS keeps the close: totals unchanged, profit moved to retained earnings, nothing left "unclosed".
      expect(row(after.bs, "total_assets")).toBe(row(before.bs, "total_assets"));
      expect(row(after.bs, "total_equity")).toBe(row(before.bs, "total_equity"));
      expect(row(after.bs, "profit_for_the_period")).toBe(0);
      expect(row(after.bsNext, "unclosed_earlier_profit")).toBe(0);
      expect(row(after.bsNext, "profit_for_the_period")).toBe(123_467);
      expect(after.bs.validations.map((v) => v.code)).not.toContain("BS_NOT_BALANCED");
      expect(after.tb.validations.map((v) => v.code)).not.toContain("TB_NOT_BALANCED");

      const inv = await checkLedgerInvariants(T);
      expect(inv.inv1.ok).toBe(true);
      expect(inv.inv2.ok).toBe(true);
      if (T === TF) expect(inv.inv3.ok).toBe(true);

      // P&L drill (L2): the revenue cell's lines tie to the cell and never list the closing journal.
      const cell = after.pl.rows.find((r) => r.id === "pl.line.revenue_from_operations")!.cells[0];
      const l2: any = await drillCell(T, cell.cellKey, "pl", { level: "lines", accountId: accts[T]["410110"], groupBy: "origin" });
      expect(l2.matchesCell).toBe(true);
      expect(l2.lines.some((l: any) => l.origin === "year_end_close")).toBe(false);
      expect(l2.groups.map((g: any) => g.key)).not.toContain("year_end_close");
    }
    // D13 parity: the same ledger gives the same statements on both paths (account rows carry each tenant's own ids).
    const amounts = (x: Awaited<ReturnType<typeof statement>>) => x.rows.map((r) => [r.label, r.cells.map((c) => c.amountMinor)]);
    for (const [type, from, to] of [["pl", "2025-04-01", "2026-03-31"], ["cf", "2025-04-01", "2026-03-31"], ["bs", "2026-04-01", "2026-06-30"], ["tb", "2025-04-01", "2026-03-31"]] as const) {
      expect(amounts(await statement(TF, type, from, to)), type).toEqual(amounts(await statement(TU, type, from, to)));
    }
  }, 120_000);

  it("AT-29: nothing posts into or out of the closed year; drafts and later years still work", async () => {
    const a = accts[TF];
    await expect(post(TF, "2025-12-01T06:00:00Z", a["110210"], a["410110"], 10)).rejects.toBeInstanceOf(FiscalYearClosedError);
    await expect(post(TF, "2026-03-31T18:00:00Z", a["110210"], a["410110"], 10)).rejects.toBeInstanceOf(FiscalYearClosedError); // 31 Mar IST
    const draft = await post(TF, "2025-12-01T06:00:00Z", a["110210"], a["410110"], 10, "draft");
    await expect(updateJournalEntry(TF, draft._id, { status: "posted", voucherStatus: "posted" })).rejects.toMatchObject({ code: "FISCAL_YEAR_CLOSED", fiscalYear: FY });
    // A draft may be moved out of the closed year and posted there.
    const moved = await updateJournalEntry(TF, draft._id, { header: { ...draft.header, date: new Date("2026-04-20T06:00:00Z") }, status: "posted", voucherStatus: "posted" });
    expect(moved?.status).toBe("posted");
    // A posted journal of the closed year can't be edited, nor moved out of it.
    const old = await JournalEntry.findOne({ tenantId: TF, "header.date": new Date("2025-09-15T06:00:00Z") }).lean<any>();
    await expect(updateJournalEntry(TF, old._id, { header: { ...old.header, date: new Date("2026-05-01T06:00:00Z") } })).rejects.toBeInstanceOf(FiscalYearClosedError);
    expect((await post(TF, "2026-04-02T06:00:00Z", a["110210"], a["410110"], 10)).status).toBe("posted");
    expect((await checkLedgerInvariants(TF)).inv3.ok).toBe(true);
  }, 60_000);

  it("refuses a second close, an unfinished year, and an earlier year while a later one is closed", async () => {
    await expect(closeFiscalYear(TF, FY, admin)).rejects.toMatchObject({ status: 409, code: "ALREADY_CLOSED" });
    await expect(closeFiscalYear(TF, "2026-27", admin, new Date("2026-12-09T06:00:00Z"))).rejects.toMatchObject({
      status: 422, code: "CLOSE_GATES_FAILED", details: { gates: [expect.objectContaining({ gate: "YEAR_NOT_ENDED" })] },
    });
    await expect(closeFiscalYear(TF, "2023-24", admin)).rejects.toMatchObject({ status: 409, code: "LATER_YEAR_CLOSED" });
    await expect(reopenFiscalYear(TF, "2024-25", admin, "wrong year")).rejects.toMatchObject({ status: 409, code: "LATER_YEAR_CLOSED" });
    await expect(closeFiscalYear(TF, "2025-27", admin)).rejects.toMatchObject({ status: 400, code: "INVALID_FISCAL_YEAR" });
  });

  it("AT-30: only an admin with a reason reopens; the close is reversed, logged, and the year can be closed again", async () => {
    await expect(reopenFiscalYear(TU, FY, { ...admin, userRole: "finance" }, "fix")).rejects.toMatchObject({ status: 403 });
    await expect(reopenFiscalYear(TU, FY, admin, " ")).rejects.toMatchObject({ status: 400, code: "REASON_REQUIRED" });
    const bsClosed = await statement(TU, "bs", "2026-04-01", "2026-06-30");
    const res = await reopenFiscalYear(TU, FY, admin, "Late supplier bill");
    expect(res.status).toBe("reopened");
    const rev = await JournalEntry.findById(res.reversalJournalId).lean<any>();
    const rec = await FiscalYearClose.findOne({ tenantId: TU, fiscalYear: FY }).lean<any>();
    const closing = await JournalEntry.findById(rec.closingJournalId).lean<any>();
    expect(String(rev.reversedEntryId)).toBe(String(closing._id));
    expect(closing.isReversed).toBe(true);
    expect(rev.header.date.toISOString()).toBe(closing.header.date.toISOString());
    expect(rec.reopenReason).toBe("Late supplier bill");
    expect(await ActivityLog.countDocuments({ tenantId: TU, activity: "fiscal_year_reopened" })).toBe(1);
    expect(await ActivityLog.countDocuments({ tenantId: TU, activity: "fiscal_year_closed" })).toBe(2); // FY 2024-25 and 2025-26

    const bsOpen = await statement(TU, "bs", "2026-04-01", "2026-06-30");
    expect(row(bsOpen, "unclosed_earlier_profit")).toBe(2_501_026); // FY 2024-25 stays closed
    expect(row(bsOpen, "total_equity")).toBe(row(bsClosed, "total_equity"));
    expect(row(await statement(TU, "pl", "2025-04-01", "2026-03-31"), "profit_for_the_period")).toBe(2_501_026);

    // Posting into the year works again; then it closes again with the new figure.
    const a = accts[TU];
    await post(TU, "2026-02-01T06:00:00Z", a["610310"], a["110210"], 1_000);
    await expect(reopenFiscalYear(TU, FY, admin, "again")).rejects.toMatchObject({ status: 409, code: "NOT_CLOSED" });
    const again = await closeFiscalYear(TU, FY, admin);
    expect(again.profitMinor).toBe(2_401_026);
    expect((await FiscalYearClose.findOne({ tenantId: TU, fiscalYear: FY }).lean<any>()).history.map((h: any) => h.action)).toEqual(["closed", "reopened", "closed"]);
    expect(row(await statement(TU, "bs", "2026-04-01", "2026-06-30"), "unclosed_earlier_profit")).toBe(0);
    const inv = await checkLedgerInvariants(TU);
    expect(inv.inv1.ok && inv.inv2.ok).toBe(true);
  }, 60_000);

  it("gates: suspense, opening difference and drafts in the year refuse the close and are listed", async () => {
    const a = await chart(TG, true);
    await post(TG, "2025-05-01T06:00:00Z", a["999910"], a["110210"], 50);
    await post(TG, "2025-05-02T06:00:00Z", a["110210"], a["999920"], 75);
    const draft = await post(TG, "2025-06-01T06:00:00Z", a["610310"], a["110210"], 20, "draft");
    const err = await closeFiscalYear(TG, FY, admin).catch((e) => e);
    expect(err).toBeInstanceOf(YearEndError);
    expect(err.status).toBe(422);
    const gates = Object.fromEntries(err.details.gates.map((g: any) => [g.gate, g]));
    expect(gates.MUST_BE_ZERO.items.map((i: any) => i.code).sort()).toEqual(["999910", "999920"]);
    expect(gates.DRAFT_JOURNALS.items.map((i: any) => i.journalId)).toEqual([String(draft._id)]);
    expect(await FiscalYearClose.countDocuments({ tenantId: TG })).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: TG, origin: "year_end_close" })).toBe(0);
  }, 60_000);

  it("CT-12: a proprietorship closes profit and drawings to capital; two capital accounts need the capital role", async () => {
    const a = await chart(TP, true, ["proprietorship"]);
    expect(a["319910"]).toBeUndefined();
    await post(TP, "2025-05-01T06:00:00Z", a["110210"], a["310210"], 10_000);
    await post(TP, "2025-06-01T06:00:00Z", a["112110"], a["410110"], 4_000);
    await post(TP, "2025-07-01T06:00:00Z", a["310220"], a["110210"], 500); // drawings

    // A second capital account and no chosen role: refuse until one is chosen.
    await AccountRole.deleteOne({ tenantId: TP, role: "capital" });
    const partner = await Account.create({ tenantId: TP, code: "310230", accountCode: "310230", name: "Partner B capital", accountName: "Partner B capital", accountClass: "share_capital", isPosting: true, isActive: true });
    const err = await closeFiscalYear(TP, FY, admin).catch((e) => e);
    expect(err.status).toBe(422);
    const gate = err.details.gates.find((g: any) => g.gate === "CAPITAL_ROLE_REQUIRED");
    expect(gate.items.map((i: any) => i.code).sort()).toEqual(["310210", "310230"]);

    await setRoleAccount(TP, "capital", a["310210"], { userId: USER });
    await closeFiscalYear(TP, FY, admin);
    const bs = await getCapital(TP, a["310210"]);
    expect(bs).toBe(-(10_000 + 4_000 - 500) * 100); // credit balance: capital + profit - drawings
    expect(await getCapital(TP, a["310220"])).toBe(0);
    expect(await getCapital(TP, String(partner._id))).toBe(0);
    const tb = await statement(TP, "tb", "2025-04-01", "2026-03-31");
    expect(tb.validations.map((v) => v.code)).not.toContain("TB_NOT_BALANCED");
  }, 60_000);

  it("routes: auth, status and plan, close/reopen roles, tenant isolation", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    expect((await closePOST(makeRequest("http://x/api"), params(FY))).status).toBe(401);

    session(TF);
    const list = await (await listGET()).json();
    expect(list.years.map((y: any) => y.fiscalYear)).toEqual([FY, "2024-25"]);
    const st = await (await statusGET(makeRequest("http://x/api"), params(FY))).json();
    expect(st.status).toBe("closed");
    expect(st.plan).toBeNull();
    const open = await (await statusGET(makeRequest("http://x/api"), params("2026-27"))).json();
    expect(open.status).toBe("open");
    expect(open.plan.gates.map((g: any) => g.gate)).toContain("YEAR_NOT_ENDED");
    expect((await statusGET(makeRequest("http://x/api"), params("bad"))).status).toBe(400);

    // finance cannot reopen; admin can (route reads the role from the session).
    const reopenReq = () => makeRequest("http://x/api", { method: "POST", body: JSON.stringify({ reason: "Audit adjustment" }) });
    expect((await reopenPOST(reopenReq(), params(FY))).status).toBe(403);
    session(TG, "admin");
    expect((await reopenPOST(reopenReq(), params(FY))).status).toBe(409); // TG has no closed year: never TF's record
    expect((await (await listGET()).json()).years).toEqual([]);
    session(TF, "admin");
    const r = await reopenPOST(reopenReq(), params(FY));
    expect(r.status).toBe(200);
    session(TF, "finance");
    const c = await closePOST(makeRequest("http://x/api", { method: "POST" }), params(FY));
    expect(c.status).toBe(200);
    expect((await c.json()).status).toBe("closed");
  }, 60_000);
});

async function getCapital(T: string, accountId: string) {
  const rows = await JournalEntry.aggregate([
    { $match: { tenantId: T, status: "posted" } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": new mongoose.Types.ObjectId(accountId) } },
    { $group: { _id: null, net: { $sum: { $subtract: [{ $round: [{ $multiply: ["$lineIds.debit", 100] }, 0] }, { $round: [{ $multiply: ["$lineIds.credit", 100] }, 0] }] } } } },
  ]);
  return rows[0]?.net ?? 0;
}
