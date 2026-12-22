/**
 * §61.14 #6 / COR-18: what a foreign bank account holds in its own currency, and what it is carried at in the books.
 * Units come only from journal lines that recorded them (`currencyId` + `amountCurrency`) or from a balance a person
 * stated on an adjustment. They are never worked back from rupees: that needs a rate nobody recorded.
 */
import type { ClientSession } from "mongoose";
import type mongoose from "mongoose";
import BankAccount from "@/models/finance/BankAccount";
import CurrencyAdjustment from "@/models/finance/CurrencyAdjustment";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export class FxRevaluationError extends Error {
  readonly status = 422;
  constructor(message: string, readonly code: string, readonly accounts: Array<{ glAccountId: string; name: string }> = []) {
    super(message);
    this.name = "FxRevaluationError";
  }
}

export type FxPosition = {
  glAccountId: mongoose.Types.ObjectId;
  name: string;
  /** Foreign units held at the end of the day. */
  units: number;
  /** Rupees the account is carried at, before this adjustment. */
  baseBalance: number;
  /** Stated balance minus recorded units: stored on the adjustment, so the next one starts from the stated balance. */
  unitsCorrection: number;
};

const round2 = (n: number) => Number(n.toFixed(2));

export async function foreignBankPositions(opts: {
  tenantId: string;
  currency: string;
  asOf: Date;
  /** Balances the user read from the bank statement, by ledger account id. */
  stated: Record<string, unknown>;
  session: ClientSession | null;
}): Promise<FxPosition[]> {
  const { tenantId, currency, asOf, stated, session } = opts;
  const banks = await BankAccount.find({ tenantId, currency, glAccountId: { $ne: null } }, "accountName glAccountId", { session }).lean<any[]>();
  const byGl = new Map<string, any>(banks.map((b) => [String(b.glAccountId), b]));
  if (!byGl.size) return [];
  const glIds = [...byGl.values()].map((b) => b.glAccountId);

  const shared = await BankAccount.findOne({ tenantId, currency: { $ne: currency }, glAccountId: { $in: glIds } }, "accountName glAccountId", { session }).lean<any>();
  if (shared) {
    const own = byGl.get(String(shared.glAccountId));
    throw new FxRevaluationError(
      `"${own.accountName}" and "${shared.accountName}" use the same ledger account in different currencies. Give the ${currency} account its own ledger account first.`,
      "SHARED_LEDGER_ACCOUNT",
    );
  }

  const adjustments = await CurrencyAdjustment.find({ tenantId, currency }, "journalEntryId journalEntryIds balances asOf createdAt", { session }).lean<any[]>();
  // Revaluations change the rupee value only. Newer ones record 0 units on their bank line; older ones are known by id.
  const revaluationIds = adjustments.flatMap((a) => [a.journalEntryId, ...(a.journalEntryIds ?? [])]).filter(Boolean);
  const isRevaluation = new Set(revaluationIds.map(String));
  const statements = adjustments.filter((a) => a.asOf && a.asOf <= asOf);

  const journals = await JournalEntry.find(
    { tenantId, status: DOCUMENT_STATUS.POSTED, "header.date": { $lte: asOf }, "lineIds.accountId": { $in: glIds } },
    "header.date lineIds.accountId lineIds.debit lineIds.credit lineIds.currencyId lineIds.amountCurrency reversedEntryId createdAt",
    { session },
  ).lean<any[]>();

  const missing: Array<{ glAccountId: string; name: string }> = [];
  const positions: FxPosition[] = [];
  for (const [gl, bank] of byGl) {
    const corrections = statements.flatMap((a) =>
      (a.balances ?? []).filter((b: any) => b.stated && String(b.glAccountId) === gl).map((b: any) => ({ units: b.unitsCorrection, asOf: a.asOf, createdAt: a.createdAt })));
    let units = corrections.reduce((sum, c) => sum + c.units, 0);
    let baseBalance = 0;
    let unknown = false;
    for (const je of journals) {
      for (const line of je.lineIds) {
        if (String(line.accountId) !== gl) continue;
        baseBalance += (line.debit || 0) - (line.credit || 0);
        if (isRevaluation.has(String(je._id)) || isRevaluation.has(String(je.reversedEntryId))) continue;
        if (line.currencyId === currency && Number.isFinite(line.amountCurrency)) units += line.amountCurrency;
        // A line without units is settled only by a balance stated later, for its date or after.
        else unknown ||= !corrections.some((c) => je.header.date <= c.asOf && je.createdAt <= c.createdAt);
      }
    }
    const given = stated[gl];
    const isStated = given !== undefined && given !== null && String(given).trim() !== "";
    if (isStated && !Number.isFinite(Number(given))) throw new FxRevaluationError(`Enter the ${currency} balance of "${bank.accountName}" as a number.`, "INVALID_FOREIGN_BALANCE");
    if (unknown && !isStated) missing.push({ glAccountId: gl, name: bank.accountName });
    const held = isStated ? Number(given) : units;
    positions.push({ glAccountId: bank.glAccountId, name: bank.accountName, units: round2(held), baseBalance: round2(baseBalance), unitsCorrection: isStated ? round2(held - units) : 0 });
  }
  if (missing.length) {
    throw new FxRevaluationError(
      `Some entries in ${missing.map((m) => `"${m.name}"`).join(", ")} don't record a ${currency} amount. Enter the ${currency} balance from the bank statement for this date.`,
      "FOREIGN_BALANCE_REQUIRED",
      missing,
    );
  }
  return positions;
}
