/**
 * Books-health invariants (Finance guide INV-1, INV-2, INV-3), read-only, for the QA-02/03 tests
 * and nightly reconciliation monitor (ACC-11, QA-06). Amounts are compared in integer paise.
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Account from "@/models/finance/Account";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { BUSINESS_TIMEZONE } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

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
