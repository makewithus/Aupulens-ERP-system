/**
 * Books-health invariants (Finance guide INV-1, INV-2, INV-3), read-only, for the QA-02/03 tests
 * and nightly reconciliation monitor (ACC-11, QA-06). Amounts are compared in integer paise.
 */
import { inrMinor } from "@/lib/accounting/fxRate";
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Account from "@/models/finance/Account";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { BUSINESS_TIMEZONE } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS, PRODUCTION_STATUS, PROJECT_STATUS } from "@/lib/constants/statuses";
import AiEvent from "@/models/ai/AiEvent";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Invoice from "@/models/finance/Invoice";
import BankStatement from "@/models/finance/BankStatement";
import StockMove from "@/models/inventory/StockMove";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Payroll from "@/models/hr/Payroll";
import Project from "@/models/shared/Project";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";

const paise = (field: string) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });

type BucketSummary = {
  accountId: string;
  period: string;
  debitMinor: number;
  creditMinor: number;
  netMinor: number;
  lineCount: number;
};

export type BucketDiff = {
  accountId: string;
  period: string;
  expectedDebitMinor: number;
  actualDebitMinor: number;
  expectedCreditMinor: number;
  actualCreditMinor: number;
  expectedLineCount: number;
  actualLineCount: number;
};

export type InvariantReport = {
  /** INV-1: posted entries whose debits and credits differ, and the tenant-wide difference (paise). */
  inv1: { ok: boolean; unbalancedEntries: string[]; tenantDiffMinor: number };
  /** INV-2: assets = liabilities + equity + (income - expenses), in paise. */
  inv2: { ok: boolean; assetsMinor: number; liabilitiesMinor: number; equityMinor: number; profitMinor: number; unclassifiedAccounts: string[] };
  /** INV-3 (ACC-10/11): posted JournalEntry lines === journal_lines === ledger_balances in paise. */
  inv3: {
    ok: boolean;
    entryDebitMinor: number;
    entryCreditMinor: number;
    lineDebitMinor: number;
    lineCreditMinor: number;
    balanceDebitMinor: number;
    balanceCreditMinor: number;
    entryLineCount: number;
    lineCount: number;
    balanceLineCount: number;
    journalVsLinesDiffs: BucketDiff[];
    linesVsBalancesDiffs: BucketDiff[];
  };
  ok: boolean;
};

function compareBuckets(
  expected: Map<string, BucketSummary>,
  actual: Map<string, BucketSummary>,
): BucketDiff[] {
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  const diffs: BucketDiff[] = [];
  for (const key of keys) {
    const e = expected.get(key);
    const a = actual.get(key);
    const [accountId, period] = key.split("\0");
    const ed = e?.debitMinor ?? 0;
    const ad = a?.debitMinor ?? 0;
    const ec = e?.creditMinor ?? 0;
    const ac = a?.creditMinor ?? 0;
    const en = e?.netMinor ?? 0;
    const an = a?.netMinor ?? 0;
    const el = e?.lineCount ?? 0;
    const al = a?.lineCount ?? 0;
    if (ed !== ad || ec !== ac || en !== an || el !== al) {
      diffs.push({
        accountId,
        period,
        expectedDebitMinor: ed,
        actualDebitMinor: ad,
        expectedCreditMinor: ec,
        actualCreditMinor: ac,
        expectedLineCount: el,
        actualLineCount: al,
      });
    }
  }
  return diffs;
}

export async function checkLedgerInvariants(
  tenantId: string,
  options: { session?: mongoose.ClientSession | null } = {},
): Promise<InvariantReport> {
  const session = options.session ?? null;
  const posted = { tenantId, status: DOCUMENT_STATUS.POSTED };

  const perEntry = await JournalEntry.aggregate<{ _id: unknown; diff: number }>([
    { $match: posted },
    { $unwind: "$lineIds" },
    { $group: { _id: "$_id", diff: { $sum: { $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] } } } },
  ]).session(session);
  const unbalancedEntries = perEntry.filter((e) => e.diff !== 0).map((e) => String(e._id));
  const tenantDiffMinor = perEntry.reduce((sum, e) => sum + e.diff, 0);

  const perAccount = await JournalEntry.aggregate<{ _id: mongoose.Types.ObjectId; net: number }>([
    { $match: posted },
    { $unwind: "$lineIds" },
    { $group: { _id: "$lineIds.accountId", net: { $sum: { $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] } } } },
  ]).session(session);
  const accounts = await Account.find(
    { tenantId, _id: { $in: perAccount.map((a) => a._id) } },
    "accountClass",
    session ? { session } : undefined,
  ).lean<Array<{ _id: unknown; accountClass?: string }>>();
  const classOf = new Map(accounts.map((a) => [String(a._id), a.accountClass]));

  const totals = { ASSET: 0, LIABILITY: 0, EQUITY: 0, INCOME: 0, EXPENSE: 0 };
  const unclassifiedAccounts: string[] = [];
  for (const { _id, net } of perAccount) {
    const element = getAccountClass(classOf.get(String(_id)) ?? "")?.element;
    if (!element) {
      if (net !== 0) unclassifiedAccounts.push(String(_id));
      continue;
    }
    totals[element] += net; // debit-positive
  }
  const assetsMinor = totals.ASSET;
  const liabilitiesMinor = -totals.LIABILITY;
  const equityMinor = -totals.EQUITY;
  const profitMinor = -totals.INCOME - totals.EXPENSE;

  // INV-3: compare (accountId, period) totals across posted JournalEntry, journal_lines, and ledger_balances.
  type RawBucketRow = {
    _id: { accountId: unknown; period: string };
    debitMinor: number;
    creditMinor: number;
    netMinor: number;
    lineCount: number;
  };

  const entryBucketsRaw = await JournalEntry.aggregate<RawBucketRow>([
    { $match: posted },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $ne: null } } },
    {
      $project: {
        accountId: "$lineIds.accountId",
        period: {
          $dateToString: {
            date: { $ifNull: ["$header.date", "$createdAt"] },
            format: "%Y-%m",
            timezone: BUSINESS_TIMEZONE,
          },
        },
        debitMinor: paise("$lineIds.debit"),
        creditMinor: paise("$lineIds.credit"),
      },
    },
    {
      $group: {
        _id: { accountId: "$accountId", period: "$period" },
        debitMinor: { $sum: "$debitMinor" },
        creditMinor: { $sum: "$creditMinor" },
        netMinor: { $sum: { $subtract: ["$debitMinor", "$creditMinor"] } },
        lineCount: { $sum: 1 },
      },
    },
  ]).session(session);

  const lineBucketsRaw = await JournalLine.aggregate<RawBucketRow>([
    { $match: { tenantId } },
    {
      $group: {
        _id: { accountId: "$accountId", period: "$period" },
        debitMinor: { $sum: "$debitMinor" },
        creditMinor: { $sum: "$creditMinor" },
        netMinor: { $sum: "$netMinor" },
        lineCount: { $sum: 1 },
      },
    },
  ]).session(session);

  const balanceBucketsRaw = await LedgerBalance.aggregate<RawBucketRow>([
    { $match: { tenantId } },
    {
      $group: {
        _id: { accountId: "$accountId", period: "$period" },
        debitMinor: { $sum: "$debitMinor" },
        creditMinor: { $sum: "$creditMinor" },
        netMinor: { $sum: "$netMinor" },
        lineCount: { $sum: "$lineCount" },
      },
    },
  ]).session(session);

  const toMap = (rows: RawBucketRow[]) => {
    const m = new Map<string, BucketSummary>();
    let debitMinor = 0;
    let creditMinor = 0;
    let lineCount = 0;
    for (const r of rows) {
      const accountId = String(r._id.accountId);
      const period = String(r._id.period);
      const d = Math.round(r.debitMinor || 0);
      const c = Math.round(r.creditMinor || 0);
      const n = Math.round(r.netMinor || 0);
      const l = Math.round(r.lineCount || 0);
      m.set(`${accountId}\0${period}`, { accountId, period, debitMinor: d, creditMinor: c, netMinor: n, lineCount: l });
      debitMinor += d;
      creditMinor += c;
      lineCount += l;
    }
    return { map: m, debitMinor, creditMinor, lineCount };
  };

  const entryAgg = toMap(entryBucketsRaw);
  const lineAgg = toMap(lineBucketsRaw);
  const balanceAgg = toMap(balanceBucketsRaw);
  const journalVsLinesDiffs = compareBuckets(entryAgg.map, lineAgg.map);
  const linesVsBalancesDiffs = compareBuckets(lineAgg.map, balanceAgg.map);

  const inv1 = { ok: unbalancedEntries.length === 0 && tenantDiffMinor === 0, unbalancedEntries, tenantDiffMinor };
  const inv2 = {
    ok: unclassifiedAccounts.length === 0 && assetsMinor === liabilitiesMinor + equityMinor + profitMinor,
    assetsMinor, liabilitiesMinor, equityMinor, profitMinor, unclassifiedAccounts,
  };
  const inv3 = {
    ok:
      journalVsLinesDiffs.length === 0 &&
      linesVsBalancesDiffs.length === 0 &&
      entryAgg.debitMinor === lineAgg.debitMinor &&
      lineAgg.debitMinor === balanceAgg.debitMinor &&
      entryAgg.creditMinor === lineAgg.creditMinor &&
      lineAgg.creditMinor === balanceAgg.creditMinor &&
      entryAgg.lineCount === lineAgg.lineCount &&
      lineAgg.lineCount === balanceAgg.lineCount,
    entryDebitMinor: entryAgg.debitMinor,
    entryCreditMinor: entryAgg.creditMinor,
    lineDebitMinor: lineAgg.debitMinor,
    lineCreditMinor: lineAgg.creditMinor,
    balanceDebitMinor: balanceAgg.debitMinor,
    balanceCreditMinor: balanceAgg.creditMinor,
    entryLineCount: entryAgg.lineCount,
    lineCount: lineAgg.lineCount,
    balanceLineCount: balanceAgg.lineCount,
    journalVsLinesDiffs,
    linesVsBalancesDiffs,
  };

  return { inv1, inv2, inv3, ok: inv1.ok && inv2.ok && inv3.ok };
}

/**
 * INV-5 (EVT-02..07, D32): every posted/finished business document of a module has its business_events outbox row
 * (joined on payload.documentId). Kept out of checkLedgerInvariants so INV-1..3 callers are unchanged; `since` limits
 * the check to documents changed after module emission went live (older documents never had events).
 */
export const INV5_CHECKS = [
  { module: "sales", model: () => SalesInvoice, filter: { "journalEntryIds.0": { $exists: true } }, eventKey: "sales.invoice.posted" },
  { module: "purchase", model: () => Invoice, filter: { moveType: "in_invoice", state: DOCUMENT_STATUS.POSTED }, eventKey: "purchase.bill.posted" },
  { module: "inventory", model: () => StockMove, filter: { "accounting.journalEntryId": { $ne: null } }, eventKey: "inventory.move.accounted" },
  { module: "manufacturing", model: () => ManufacturingOrder, filter: { productionStatus: PRODUCTION_STATUS.FINISHED }, eventKey: "mfg.order.stage_changed", status: PRODUCTION_STATUS.FINISHED },
  { module: "hr", model: () => Payroll, filter: { status: "posted_to_gl" }, eventKey: "hr.payroll.posted" },
  { module: "projects", model: () => Project, filter: { status: PROJECT_STATUS.COMPLETED }, eventKey: "projects.project.status_changed", status: PROJECT_STATUS.COMPLETED },
] as const;

export type Inv5Report = { ok: boolean; modules: Record<string, { documents: number; missing: string[] }> };

export async function checkInv5(
  tenantId: string,
  options: { since?: Date; modules?: string[]; session?: mongoose.ClientSession | null } = {},
): Promise<Inv5Report> {
  const session = options.session ?? null;
  const modules: Inv5Report["modules"] = {};
  for (const c of INV5_CHECKS) {
    if (options.modules && !options.modules.includes(c.module)) continue;
    // shortcut: distinct() holds every id in memory (16 MB cap); move to a $lookup anti-join when a tenant has ~200k documents.
    const ids = (await (c.model() as mongoose.Model<any>)
      .distinct("_id", { tenantId, ...c.filter, ...(options.since ? { updatedAt: { $gte: options.since } } : {}) })
      .session(session)).map(String);
    const seen = new Set((await AiEvent.distinct("payload.documentId", {
      tenantId, stream: "business", eventKey: c.eventKey, "payload.documentId": { $in: ids },
      ...("status" in c ? { "payload.status": c.status } : {}),
    }).session(session)).map(String));
    modules[c.module] = { documents: ids.length, missing: ids.filter((id) => !seen.has(id)) };
  }
  return { ok: Object.values(modules).every((m) => m.missing.length === 0), modules };
}

export type ExtendedInvariantReport = {
  inv4: { ok: boolean; arGlMinor: number; arSubMinor: number; arDiffMinor: number; apGlMinor: number; apSubMinor: number; apDiffMinor: number };
  inv6: { ok: boolean; badAccountIds: string[]; badEntryIds: string[] };
  inv7: { ok: boolean; taxGlMinor: number; invoiceTaxMinor: number; diffMinor: number };
  inv8: {
    ok: boolean;
    informational: boolean;
    stockAccountCount: number;
    stockGlMinor: number;
    valuationTotalMinor?: number;
    diffMinor?: number;
  };
  inv10: { ok: boolean; mismatches: Array<{ accountId: string; glMinor: number; statementMinor: number }> };
};

async function sumPostedGlByAccounts(tenantId: string, accountIds: mongoose.Types.ObjectId[]): Promise<Map<string, { debitMinor: number; creditMinor: number }>> {
  const out = new Map<string, { debitMinor: number; creditMinor: number }>();
  if (accountIds.length === 0) return out;
  const rows = await JournalEntry.aggregate<{ _id: mongoose.Types.ObjectId; debitMinor: number; creditMinor: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $in: accountIds } } },
    {
      $group: {
        _id: "$lineIds.accountId",
        debitMinor: { $sum: paise("$lineIds.debit") },
        creditMinor: { $sum: paise("$lineIds.credit") },
      },
    },
  ]);
  for (const r of rows) out.set(String(r._id), { debitMinor: r.debitMinor, creditMinor: r.creditMinor });
  return out;
}

/**
 * Extended books-health invariants INV-4, INV-6, INV-7, INV-8 (informational), and INV-10 (D51 / AGT-07).
 * Minimal tenants without AR/AP, tax control accounts, or reconciled bank statements cleanly evaluate as passing.
 */
export async function checkExtendedInvariants(tenantId: string): Promise<ExtendedInvariantReport> {
  const accounts = await Account.find({ tenantId })
    .select("_id name account_type accountClass controlRole isPosting isActive status")
    .lean<Array<{ _id: mongoose.Types.ObjectId; name?: string; account_type?: string; accountClass?: string; controlRole?: string; isPosting?: boolean; isActive?: boolean; status?: string }>>();

  // INV-4: AR/AP subledger control tie (Invoice out_invoice / in_invoice vs AR/AP control GL)
  const arAccts = accounts.filter(
    (a) => a.controlRole === "AR" || a.account_type === "asset_receivable" || a.accountClass === "trade_receivable",
  );
  const apAccts = accounts.filter(
    (a) => a.controlRole === "AP" || a.account_type === "liability_payable" || a.accountClass === "trade_payable",
  );
  const [arGlMap, apGlMap, openInvoices] = await Promise.all([
    sumPostedGlByAccounts(tenantId, arAccts.map((a) => a._id)),
    sumPostedGlByAccounts(tenantId, apAccts.map((a) => a._id)),
    Invoice.find({ tenantId, state: DOCUMENT_STATUS.POSTED, moveType: { $in: ["out_invoice", "in_invoice"] }, paymentState: { $ne: "paid" }, isHistoryOnly: { $ne: true } })
      .select("moveType amountResidual amountTotal currencyId exchangeRate")
      .lean<Array<{ moveType: string; amountResidual?: number; amountTotal?: number; currencyId?: string; exchangeRate?: number }>>(),
  ]);
  let arGlMinor = 0;
  for (const v of arGlMap.values()) arGlMinor += v.debitMinor - v.creditMinor;
  let apGlMinor = 0;
  for (const v of apGlMap.values()) apGlMinor += v.creditMinor - v.debitMinor;
  let arSubMinor = 0;
  let apSubMinor = 0;
  for (const inv of openInvoices) {
    const resMinor = inrMinor(inv, inv.amountResidual ?? inv.amountTotal);
    if (inv.moveType === "out_invoice") arSubMinor += resMinor;
    else if (inv.moveType === "in_invoice") apSubMinor += resMinor;
  }
  const arDiffMinor = arGlMinor - arSubMinor;
  const apDiffMinor = apGlMinor - apSubMinor;
  const inv4Ok = (arAccts.length === 0 || Math.abs(arDiffMinor) <= 100) && (apAccts.length === 0 || Math.abs(apDiffMinor) <= 100);

  // INV-6: No posted journal lines referencing non-posting group headers, inactive, or archived accounts
  const nonPostingIds = accounts.filter((a) => a.isPosting === false || a.isActive === false || a.status === "archived").map((a) => a._id);
  let badEntryIds: string[] = [];
  if (nonPostingIds.length > 0) {
    badEntryIds = (
      await JournalEntry.distinct("_id", { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $in: nonPostingIds } })
    ).map(String);
  }

  // INV-7: GST control GL vs posted Invoice + SalesInvoice GST (excludes TDS/TCS/payroll/income-tax accounts).
  const taxAccts = accounts.filter((a) => {
    const isTaxClass = a.controlRole === "TAX" || /^(tax_|gst_)/.test(a.accountClass ?? "");
    if (!isTaxClass) return false;
    const nm = String(a.name ?? "");
    if (/\b(tds|tcs|provident|pf|esi|professional tax|income tax|refund|advance tax|statutory)\b/i.test(nm)) return false;
    return /\b(gst|cgst|sgst|igst|utgst|cess|input tax|output tax)\b/i.test(nm) || /^gst_/.test(a.accountClass ?? "");
  });
  let taxGlMinor = 0;
  let invoiceTaxMinor = 0;
  let inv7Ok = true;
  if (taxAccts.length > 0) {
    const [taxGlMap, taxInvoices, taxSalesInvoices] = await Promise.all([
      sumPostedGlByAccounts(tenantId, taxAccts.map((a) => a._id)),
      Invoice.find({ tenantId, state: DOCUMENT_STATUS.POSTED, moveType: { $in: ["out_invoice", "in_invoice"] }, amountTax: { $gt: 0 }, isHistoryOnly: { $ne: true } })
        .select("moveType amountTax currencyId exchangeRate")
        .lean<Array<{ moveType: string; amountTax?: number; currencyId?: string; exchangeRate?: number }>>(),
      mongoose.models?.SalesInvoice
        ? SalesInvoice.find({ tenantId, status: { $nin: ["draft", "cancelled", "void"] }, isHistoryOnly: { $ne: true } })
            .select("isCreditNote postedSnapshot.totalTax taxes.gstBreakup currencyId exchangeRate")
            .lean<Array<{ isCreditNote?: boolean; postedSnapshot?: { totalTax?: number }; taxes?: { gstBreakup?: Array<{ amount?: number }> }; currencyId?: string; exchangeRate?: number }>>()
        : Promise.resolve([]),
    ]);
    for (const v of taxGlMap.values()) taxGlMinor += v.creditMinor - v.debitMinor;
    for (const inv of taxInvoices) {
      const t = inrMinor(inv, inv.amountTax);
      invoiceTaxMinor += inv.moveType === "out_invoice" ? t : -t;
    }
    for (const sinv of taxSalesInvoices) {
      const snap = sinv.postedSnapshot?.totalTax;
      const gst =
        typeof snap === "number"
          ? snap
          : (sinv.taxes?.gstBreakup ?? []).reduce((s, g) => s + Number(g.amount ?? 0), 0);
      invoiceTaxMinor += (sinv.isCreditNote ? -1 : 1) * inrMinor(sinv, gst);
    }
    if ((taxInvoices.length > 0 || taxSalesInvoices.length > 0) && Math.abs(taxGlMinor - invoiceTaxMinor) > 100) {
      inv7Ok = false;
    }
  }

  // INV-8 / INV-GL: Stock valuation tie — enforced when kernel.inventory.enabled OR valuation_layers exist; informational otherwise (D51).
  const stockAccts = accounts.filter((a) => a.controlRole === "INVENTORY" || a.accountClass === "inventory");
  const stockGlMap = await sumPostedGlByAccounts(tenantId, stockAccts.map((a) => a._id));
  let stockGlMinor = 0;
  for (const v of stockGlMap.values()) stockGlMinor += v.debitMinor - v.creditMinor;

  const [invKernelActive, layerAgg] = await Promise.all([
    isKernelModuleEnabled(tenantId, "inventory"),
    mongoose.models?.ValuationLayer
      ? ValuationLayer.aggregate<{ total: number; count: number }>([
          { $match: { tenantId, qtyRemaining: { $ne: 0 } } },
          { $group: { _id: null, total: { $sum: "$valueRemainingMinor" }, count: { $sum: 1 } } },
        ])
      : Promise.resolve([]),
  ]);
  // Material issued to an open production order has left its layers and sits in work in progress until it is finished.
  const [wipAgg] = await ManufacturingOrder.aggregate<{ total: number }>([
    { $match: { tenantId, "costing.wipBalanceMinor": { $nin: [0, null] } } },
    { $group: { _id: null, total: { $sum: "$costing.wipBalanceMinor" } } },
  ]);
  const layerTotalMinor = Math.round(Number(layerAgg[0]?.total ?? 0) + Number(wipAgg?.total ?? 0));
  const hasLayers = Number(layerAgg[0]?.count ?? 0) > 0;
  const inv8Active = invKernelActive || hasLayers;
  const inv8Diff = stockGlMinor - layerTotalMinor;
  const inv8Result = inv8Active
    ? {
        ok: inv8Diff === 0,
        informational: false,
        stockAccountCount: stockAccts.length,
        stockGlMinor,
        valuationTotalMinor: layerTotalMinor,
        diffMinor: inv8Diff,
      }
    : {
        ok: true,
        informational: true,
        stockAccountCount: stockAccts.length,
        stockGlMinor,
      };

  // INV-10: Bank GL vs latest posted/reconciled BankStatement closing balance
  const stmts = await BankStatement.find({ tenantId, status: { $in: [DOCUMENT_STATUS.POSTED, "reconciled", "validated"] } })
    .sort({ "header.date": -1, updatedAt: -1 })
    .select("header.journalId header.balance_end_real")
    .lean<Array<{ header?: { journalId?: mongoose.Types.ObjectId; balance_end_real?: number } }>>();
  const latestByAcct = new Map<string, number>();
  for (const s of stmts) {
    const jid = s.header?.journalId ? String(s.header.journalId) : "";
    if (!jid || latestByAcct.has(jid)) continue;
    latestByAcct.set(jid, Math.round((s.header?.balance_end_real ?? 0) * 100));
  }
  const mismatches: Array<{ accountId: string; glMinor: number; statementMinor: number }> = [];
  if (latestByAcct.size > 0) {
    const bankIds = Array.from(latestByAcct.keys()).filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
    const bankGlMap = await sumPostedGlByAccounts(tenantId, bankIds);
    for (const [acctId, statementMinor] of latestByAcct.entries()) {
      const bal = bankGlMap.get(acctId);
      const glMinor = (bal?.debitMinor ?? 0) - (bal?.creditMinor ?? 0);
      if (Math.abs(glMinor - statementMinor) > 100) {
        mismatches.push({ accountId: acctId, glMinor, statementMinor });
      }
    }
  }

  return {
    inv4: { ok: inv4Ok, arGlMinor, arSubMinor, arDiffMinor, apGlMinor, apSubMinor, apDiffMinor },
    inv6: { ok: badEntryIds.length === 0, badAccountIds: nonPostingIds.map(String), badEntryIds },
    inv7: { ok: inv7Ok, taxGlMinor, invoiceTaxMinor, diffMinor: taxGlMinor - invoiceTaxMinor },
    inv8: inv8Result,
    inv10: { ok: mismatches.length === 0, mismatches },
  };
}
