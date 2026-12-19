import { describe, expect, it, beforeAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { resolveTenantGuardMode } from "@/lib/accounting/postingGuard";
import { buildRows, buildStatement } from "@/lib/accounting/statements/engine";
import { drillCell } from "@/lib/accounting/statements/drill";
import {
  splitOpenItemsByMaturity,
  regroupWrongSideBalances,
  checkIntercompanyElimination,
} from "@/lib/accounting/statements/maturityAndRegroup";
import { runIntegrityAudit, INTEGRITY_RULES } from "@/lib/accounting/integrityRules";
import { ACCOUNT_CLASSES } from "@/lib/accounting/classes/registry";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

const TENANTS = ["t-tb1-enforce", "t-tb1-observe", "t-tb1-stmt"];
const USER_ID = new mongoose.Types.ObjectId().toString();

describe("§67.11 pure maturity split, wrong-side regrouping & intercompany elimination", () => {
  it("AT-32: splits same supplier's 18-month payable into non-current and 30-day payable into current with item drill", () => {
    const res = splitOpenItemsByMaturity({
      asOf: "2026-12-31",
      items: [
        { id: "bill-18m", accountId: "ap", classId: "trade_payable", partyId: "ven-1", docRef: "BILL-18M", dueDate: "2028-06-30", amountMinor: 5_00_000_00 },
        { id: "bill-30d", accountId: "ap", classId: "trade_payable", partyId: "ven-1", docRef: "BILL-30D", dueDate: "2027-01-30", amountMinor: 1_25_000_00 },
        { id: "bill-nodue", accountId: "ap", classId: "trade_payable", partyId: "ven-2", docRef: "BILL-ND", dueDate: null, amountMinor: 25_000_00 },
      ],
    });
    expect(res.currentMinor).toBe(1_50_000_00);
    expect(res.nonCurrentMinor).toBe(5_00_000_00);
    expect(res.missingDueDateCount).toBe(1);
    expect(res.currentItems.map((i) => i.docRef)).toEqual(["BILL-30D", "BILL-ND"]);
    expect(res.nonCurrentItems.map((i) => i.docRef)).toEqual(["BILL-18M"]);
  });

  it("AT-33: regroups vendor debit & customer credit balances per party without netting", () => {
    const out = regroupWrongSideBalances({
      partyBalances: [
        { accountId: "ap", classId: "trade_payable", partyId: "sup-a", partyName: "Alpha Tools", balanceMinor: -5_00_000_00 },
        { accountId: "ap", classId: "trade_payable", partyId: "sup-b", partyName: "Beta Castings", balanceMinor: 1_20_000_00 },
        { accountId: "ar", classId: "trade_receivable", partyId: "cus-1", partyName: "Kaveri Foods", balanceMinor: -40_000_00 },
      ],
      accountBalances: [
        { accountId: "bank-od", classId: "bank", balanceMinor: -2_00_000_00 },
      ],
    });

    // Supplier A payable stays intact (not reduced by Supplier B's ₹1.2 L debit!)
    expect(out.normalTotalsByClass.trade_payable).toBe(-5_00_000_00);
    expect(out.regrouped.some((r) => r.targetLine === "advances_to_suppliers" && r.partyId === "sup-b" && r.amountMinor === 1_20_000_00)).toBe(true);
    expect(out.regrouped.some((r) => r.targetLine === "advances_from_customers" && r.partyId === "cus-1" && r.amountMinor === -40_000_00)).toBe(true);
    expect(out.regrouped.some((r) => r.targetLine === "short_term_borrowings" && r.accountId === "bank-od")).toBe(true);
    expect(out.softWarnings.some((w) => w.code === "SUPPLIER_DEBIT_BALANCE" && w.partyId === "sup-b")).toBe(true);
  });

  it("AT-35 & AT-36: capital_creditor lands in INVESTING CF and non-agreeing intercompany pair blocks consolidation", () => {
    expect(ACCOUNT_CLASSES.capital_creditor.cashFlow).toBe("INVESTING");
    expect(checkIntercompanyElimination([
      { entityA: "HQ", entityB: "Branch-Pune", entityABalanceMinor: 2_50_000_00, entityBBalanceMinor: -2_50_000_00 },
    ]).ok).toBe(true);
    const bad = checkIntercompanyElimination([
      { entityA: "HQ", entityB: "Branch-Pune", entityABalanceMinor: 2_50_000_00, entityBBalanceMinor: -2_40_000_00 },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.mismatches[0].varianceMinor).toBe(10_00_000);
  });

  it("defines all 23 integrity rules I-01..I-23", () => {
    expect(INTEGRITY_RULES).toHaveLength(23);
  });

  it("includes asset-side financing (intercompany) in Management CF with zero CF_NOT_RECONCILED error", () => {
    const placements = [
      { accountId: "bank", code: "110210", name: "HDFC Bank", classId: "bank" as const, classBasis: "explicit" as const, element: "ASSET" as const, cashFlow: "CASH" as const, group: "Current assets", line: "Cash", subLine: null },
      { accountId: "ic", code: "122910", name: "Due from Subsidiary", classId: "intercompany" as const, classBasis: "explicit" as const, element: "ASSET" as const, cashFlow: "FINANCING" as const, group: "Current assets", line: "Intercompany", subLine: null },
    ];
    const col = new Map([
      ["bank", { openingMinor: 100_000, periodMinor: -40_000, closingMinor: 60_000, periodDrMinor: 0, periodCrMinor: 40_000 }],
      ["ic", { openingMinor: 0, periodMinor: 40_000, closingMinor: 40_000, periodDrMinor: 40_000, periodCrMinor: 0 }],
    ]);
    const res = buildRows("cf", placements as any, [col as any], ["c0"], { view: "management" });
    expect(res.validations.some((v) => v.code === "CF_NOT_RECONCILED")).toBe(false);
    expect(res.rows.find((r) => r.id === "cf.mgmt.financing.assets")?.values).toEqual([-40_000]);
  });
});

describe.skipIf(!runDb)("§67.11–67.14 & §62.1.8 DB suite (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      Counter.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      DocumentAudit.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    const q = { tenantId: { $in: TENANTS } };
    await Promise.all([
      Organization.deleteMany({ subdomain: { $in: TENANTS } }),
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      Counter.deleteMany(q),
      JournalEntry.deleteMany(q),
      JournalLine.deleteMany(q),
      LedgerBalance.deleteMany(q),
      mongoose.connection.collection("doc_audits").deleteMany(q),
      mongoose.connection.collection("audit_chain_heads").deleteMany({ _id: { $in: TENANTS as any } }),
    ]);
  });

  it("AT-34 & §62.1.8: Management P&L layers (incl. DIRECT_LABOUR COGS override) tie to Statutory net profit to the paisa and drill identically", async () => {
    const T = "t-tb1-stmt";
    await Organization.create({
      name: "Stmt Co",
      subdomain: T,
      ownerUserId: USER_ID,
      settings: { ledger: { v2: { reports: true }, guardMode: "observe" } },
    });
    await applyStartingChart({ tenantId: T, createdBy: USER_ID, rows: inStartingChart(["trading"]) });
    const accts = await Account.find({ tenantId: T }).lean<any[]>();
    const byCode = Object.fromEntries(accts.map((a) => [a.code, a]));

    const directWages = await Account.create({
      tenantId: T,
      code: "710990",
      accountCode: "710990",
      name: "Factory Direct Wages",
      accountName: "Factory Direct Wages",
      accountClass: "employee_cost",
      subtype: "DIRECT_LABOUR",
    });
    expect(directWages.plLayer).toBe("COGS");

    const post = (date: string, dr: unknown, cr: unknown, amt: number) =>
      createPostedJournalEntry(
        {
          tenantId: T,
          origin: "manual",
          voucherType: "journal",
          createdBy: USER_ID,
          header: { journalType: "general", date: new Date(date) },
          lineIds: [
            { accountId: dr, debit: amt, credit: 0 },
            { accountId: cr, debit: 0, credit: amt },
          ],
        },
        null,
        { emitEvent: false },
      );

    await post("2026-06-01T06:00:00Z", byCode["110210"]._id, byCode["410110"]._id, 10_00_000); // Revenue 10L
    await post("2026-06-02T06:00:00Z", byCode["510110"]._id, byCode["110210"]._id, 3_50_000);  // Material COGS 3.5L
    await post("2026-06-03T06:00:00Z", directWages._id, byCode["110210"]._id, 50_000);            // Direct labour COGS override 0.5L
    await post("2026-06-04T06:00:00Z", byCode["610310"]._id, byCode["110210"]._id, 1_50_000);   // OPEX 1.5L
    await post("2026-06-05T06:00:00Z", byCode["810110"]._id, byCode["120111"]._id, 50_000);     // D&A 0.5L
    await post("2026-06-06T06:00:00Z", byCode["110210"]._id, byCode["420110"]._id, 20_000);     // Other income 0.2L
    await post("2026-06-07T06:00:00Z", byCode["820110"]._id, byCode["110210"]._id, 30_000);     // Finance 0.3L
    await post("2026-06-08T06:00:00Z", byCode["910110"]._id, byCode["214110"]._id, 90_000);     // Tax 0.9L

    const [mgmt, stat] = await Promise.all([
      buildStatement({ tenantId: T, type: "pl", view: "management", from: "2026-04-01", to: "2026-06-30" }),
      buildStatement({ tenantId: T, type: "pl", view: "statutory", from: "2026-04-01", to: "2026-06-30" }),
    ]);

    const val = (s: typeof mgmt, id: string) => s.rows.find((r) => r.id === id)!.cells[0].amountMinor!;
    // Gross profit = 10L - 4L (3.5L + 0.5L) = 6L; EBITDA = 6L - 1.5L = 4.5L; EBIT = 4.5L - 0.5L = 4L
    expect(val(mgmt, "pl.mgmt.gross_profit")).toBe(6_00_000_00);
    expect(val(mgmt, "pl.mgmt.ebitda")).toBe(4_50_000_00);
    expect(val(mgmt, "pl.mgmt.ebit")).toBe(4_00_000_00);
    // AT-34: Management net profit equals statutory net profit to the paisa (4L + 0.2L - 0.3L - 0.9L = 3.0L)
    expect(val(mgmt, "pl.profit_before_tax")).toBe(val(stat, "pl.profit_before_tax"));
    expect(val(mgmt, "pl.profit_for_the_period")).toBe(3_00_000_00);
    expect(val(mgmt, "pl.profit_for_the_period")).toBe(val(stat, "pl.profit_for_the_period"));

    // Both views drill identically to accounts
    const cogsRow = mgmt.rows.find((r) => r.id === "pl.mgmt.cogs")!;
    const drill = await drillCell(T, cogsRow.cells[0].cellKey, "pl", { level: "accounts" });
    expect(drill.level).toBe("accounts");
    if (drill.level === "accounts") {
      expect(drill.totalMinor).toBe(4_00_000_00);
      expect(drill.groups).toHaveLength(2);
    }

    // Management vs Statutory BS, CF and TB have distinct management layouts and exact total tie-outs + drill
    for (const stmtType of ["bs", "cf", "tb"] as const) {
      const [mView, sView] = await Promise.all([
        buildStatement({ tenantId: T, type: stmtType, view: "management", from: "2026-04-01", to: "2026-06-30" }),
        buildStatement({ tenantId: T, type: stmtType, view: "statutory", from: "2026-04-01", to: "2026-06-30" }),
      ]);
      expect(mView.rows.map((r) => r.id)).not.toEqual(sView.rows.map((r) => r.id));
      if (stmtType === "bs") {
        expect(val(mView, "bs.total_assets")).toBe(val(sView, "bs.total_assets"));
        expect(val(mView, "bs.total_equity_and_liabilities")).toBe(val(sView, "bs.total_equity_and_liabilities"));
        const wc = mView.rows.find((r) => r.id === "bs.mgmt.working_capital")!;
        expect(wc).toBeTruthy();
        const wcDrill = await drillCell(T, wc.cells[0].cellKey, "bs", { level: "accounts" });
        expect(wcDrill.level).toBe("accounts");
      } else if (stmtType === "cf") {
        expect(val(mView, "cf.net_operating")).toBe(val(sView, "cf.net_operating"));
        expect(val(mView, "cf.net_investing")).toBe(val(sView, "cf.net_investing"));
        expect(val(mView, "cf.net_financing")).toBe(val(sView, "cf.net_financing"));
        expect(val(mView, "cf.closing_cash")).toBe(val(sView, "cf.closing_cash"));
        const inflows = mView.rows.find((r) => r.id === "cf.mgmt.inflows")!;
        const inDrill = await drillCell(T, inflows.cells[0].cellKey, "cf", { level: "accounts" });
        expect(inDrill.level).toBe("accounts");
      } else {
        expect(val(mView, "tb.total_debit")).toBe(val(sView, "tb.total_debit"));
        expect(val(mView, "tb.total_credit")).toBe(val(sView, "tb.total_credit"));
        expect(val(mView, "tb.difference")).toBe(0);
      }
    }

    // Integrity audit passes cleanly
    const audit = await runIntegrityAudit(T, { asOf: "2026-06-30" });
    expect(audit.ok).toBe(true);
  });

  it("GT-I-03 & Decision A1: per-tenant guardMode=enforce blocks concurrent second ₹6L cash payment with 422 CASH_BELOW_ZERO leaving ₹4L", async () => {
    const T_ENF = "t-tb1-enforce";
    const T_OBS = "t-tb1-observe";
    await Organization.create([
      { name: "Enforce Co", subdomain: T_ENF, ownerUserId: USER_ID, settings: { ledger: { v2: { reports: true }, guardMode: "enforce" } } },
      { name: "Legacy Co", subdomain: T_OBS, ownerUserId: USER_ID, settings: { ledger: { v2: { reports: true } } } },
    ]);

    const prevEnv = process.env.POSTING_GUARD_MODE;
    delete process.env.POSTING_GUARD_MODE;
    try {
      expect(await resolveTenantGuardMode(T_ENF)).toBe("enforce");
      expect(await resolveTenantGuardMode(T_OBS)).toBe("observe");

      await applyStartingChart({ tenantId: T_ENF, createdBy: USER_ID, rows: inStartingChart(["trading"]) });
      const cash = await Account.findOne({ tenantId: T_ENF, code: "110110" }).lean<any>();
      const cap = await Account.findOne({ tenantId: T_ENF, code: "310110" }).lean<any>();
      const exp = await Account.findOne({ tenantId: T_ENF, code: "610520" }).lean<any>();

      // Opening cash ₹10,00,000 (posted manually from capital)
      await createPostedJournalEntry(
        {
          tenantId: T_ENF,
          origin: "opening_balance",
          voucherType: "journal",
          createdBy: USER_ID,
          header: { journalType: "opening", date: new Date("2026-04-01T06:00:00Z") },
          lineIds: [
            { accountId: cash._id, debit: 10_00_000, credit: 0 },
            { accountId: cap._id, debit: 0, credit: 10_00_000 },
          ],
        },
        null,
        { emitEvent: false },
      );

      const pay6L = (ref: string) =>
        createPostedJournalEntry(
          {
            tenantId: T_ENF,
            origin: "manual",
            voucherType: "payment",
            createdBy: USER_ID,
            header: { journalType: "cash", date: new Date("2026-05-01T06:00:00Z"), ref },
            lineIds: [
              { accountId: exp._id, debit: 6_00_000, credit: 0 },
              { accountId: cash._id, debit: 0, credit: 6_00_000 },
            ],
          },
          null,
          { emitEvent: false },
        );

      const settled = await Promise.allSettled([pay6L("P1"), pay6L("P2")]);
      const ok = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");

      expect(ok).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(PostingRuleError);
      const err = rejected[0].reason as PostingRuleError;
      expect(err.status).toBe(422);
      expect(err.body.violations.some((v) => v.rule === "H-09" && v.code === "CASH_BELOW_ZERO")).toBe(true);

      // Remaining cash balance is exact ₹4,00,000
      const lb = await LedgerBalance.aggregate<{ net: number }>([
        { $match: { tenantId: T_ENF, accountId: cash._id } },
        { $group: { _id: null, net: { $sum: { $subtract: ["$debitMinor", "$creditMinor"] } } } },
      ]);
      expect(lb[0]?.net).toBe(4_00_000_00);
    } finally {
      if (prevEnv !== undefined) process.env.POSTING_GUARD_MODE = prevEnv;
    }
  });
});

