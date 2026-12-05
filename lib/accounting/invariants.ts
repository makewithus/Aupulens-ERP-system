/**
 * Books-health invariants (Finance guide INV-1, INV-2), read-only, for the QA-02/03 tests and later the
 * nightly monitor (ACC-11, QA-06). Amounts are compared in integer paise.
 *
 * shortcut: computed from posted journal lines; once ACC-10 builds journal_lines and ledger_balances, read
 * those instead and add INV-3 (projection equals lines).
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const paise = (field: string) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });

export type InvariantReport = {
  /** INV-1: posted entries whose debits and credits differ, and the tenant-wide difference (paise). */
  inv1: { ok: boolean; unbalancedEntries: string[]; tenantDiffMinor: number };
  /** INV-2: assets = liabilities + equity + (income - expenses), in paise. */
  inv2: { ok: boolean; assetsMinor: number; liabilitiesMinor: number; equityMinor: number; profitMinor: number; unclassifiedAccounts: string[] };
  ok: boolean;
};

export async function checkLedgerInvariants(tenantId: string): Promise<InvariantReport> {
  const posted = { tenantId, status: DOCUMENT_STATUS.POSTED };

  const perEntry = await JournalEntry.aggregate<{ _id: unknown; diff: number }>([
    { $match: posted },
    { $unwind: "$lineIds" },
    { $group: { _id: "$_id", diff: { $sum: { $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] } } } },
  ]);
  const unbalancedEntries = perEntry.filter((e) => e.diff !== 0).map((e) => String(e._id));
  const tenantDiffMinor = perEntry.reduce((sum, e) => sum + e.diff, 0);

  const perAccount = await JournalEntry.aggregate<{ _id: mongoose.Types.ObjectId; net: number }>([
    { $match: posted },
    { $unwind: "$lineIds" },
    { $group: { _id: "$lineIds.accountId", net: { $sum: { $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] } } } },
  ]);
  const accounts = await Account.find({ tenantId, _id: { $in: perAccount.map((a) => a._id) } }, "accountClass").lean<Array<{ _id: unknown; accountClass?: string }>>();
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

  const inv1 = { ok: unbalancedEntries.length === 0 && tenantDiffMinor === 0, unbalancedEntries, tenantDiffMinor };
  const inv2 = {
    ok: unclassifiedAccounts.length === 0 && assetsMinor === liabilitiesMinor + equityMinor + profitMinor,
    assetsMinor, liabilitiesMinor, equityMinor, profitMinor, unclassifiedAccounts,
  };
  return { inv1, inv2, ok: inv1.ok && inv2.ok };
}
