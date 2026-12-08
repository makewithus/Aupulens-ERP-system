/**
 * AIN-01 (§68 G5): match one bank statement line with one journal line on the bank account.
 * One transaction; the period lock is checked before anything is written; the amounts must tie, or the
 * caller names an account and a reason and the difference is posted as a stated adjustment journal in
 * the same transaction (Dr/Cr the bank account against that account). Nothing is marked on a refusal.
 */
import mongoose from "mongoose";
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import AccountingSettings from "@/models/finance/AccountingSettings";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { toMinor } from "@/lib/accounting/postingGuard";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export const DEFAULT_MATCH_DATE_WINDOW_DAYS = 7;
export const DEFAULT_CHEQUE_CLEARING_WINDOW_DAYS = 90;
// Backwards-compatible alias for existing callers/constants.
export const MAX_DATE_GAP_DAYS = DEFAULT_MATCH_DATE_WINDOW_DAYS;

export type BankMatchWindows = {
  regularDays: number;
  chequeDays: number;
};

export function normalizeChequeNumber(value?: string | null): string {
  if (!value) return "";
  return String(value).trim().replace(/^0+(?=\d)/, "").toLowerCase();
}

export async function getBankMatchWindows(
  tenantId: string,
  session: mongoose.ClientSession | null = null,
): Promise<BankMatchWindows> {
  const settings = await AccountingSettings.findOne({ tenantId })
    .select("banking")
    .session(session)
    .lean<{ banking?: { matchDateWindowDays?: number; chequeClearingWindowDays?: number } }>();
  const regRaw = settings?.banking?.matchDateWindowDays;
  const chqRaw = settings?.banking?.chequeClearingWindowDays;
  return {
    regularDays:
      typeof regRaw === "number" && Number.isFinite(regRaw) && regRaw >= 0
        ? regRaw
        : DEFAULT_MATCH_DATE_WINDOW_DAYS,
    chequeDays:
      typeof chqRaw === "number" && Number.isFinite(chqRaw) && chqRaw >= 0
        ? chqRaw
        : DEFAULT_CHEQUE_CLEARING_WINDOW_DAYS,
  };
}

export function evaluateBankMatchRules({
  statementLine,
  journalHeader,
  journalLine,
  windows,
}: {
  statementLine: { date: Date | string; amount: number; chequeNumber?: string | null };
  journalHeader: { date: Date | string; chequeNumber?: string | null };
  journalLine: { debit?: number; credit?: number };
  windows: BankMatchWindows;
}):
  | {
      ok: true;
      isChequeMatch: boolean;
      allowedDays: number;
      gapDays: number;
      bankMinor: number;
      bookMinor: number;
      diffMinor: number;
    }
  | {
      ok: false;
      code: "CHEQUE_MISMATCH" | "DATE_MISMATCH";
      message: string;
      details?: Record<string, unknown>;
    } {
  const bankCheque = normalizeChequeNumber(statementLine.chequeNumber);
  const bookCheque = normalizeChequeNumber(journalHeader.chequeNumber);

  if (bankCheque && bookCheque && bankCheque !== bookCheque) {
    return {
      ok: false,
      code: "CHEQUE_MISMATCH",
      message: `Cheque numbers do not match (bank ${statementLine.chequeNumber} vs book ${journalHeader.chequeNumber}).`,
      details: { bankCheque: statementLine.chequeNumber, bookCheque: journalHeader.chequeNumber },
    };
  }

  const isChequeMatch = Boolean(bankCheque && bookCheque && bankCheque === bookCheque);
  const allowedDays = isChequeMatch ? windows.chequeDays : windows.regularDays;
  const gapDays = Math.abs(+new Date(statementLine.date) - +new Date(journalHeader.date)) / 86_400_000;
  if (gapDays > allowedDays) {
    return {
      ok: false,
      code: "DATE_MISMATCH",
      message: `The bank date and the book date are ${Math.round(gapDays)} days apart (at most ${allowedDays}${isChequeMatch ? " for a cheque" : ""}).`,
      details: { gapDays: Math.round(gapDays), allowedDays, isChequeMatch },
    };
  }

  // Money in is positive on the statement and a debit on the bank account.
  const bankMinor = toMinor(statementLine.amount);
  const bookMinor = toMinor(journalLine.debit) - toMinor(journalLine.credit);
  const diffMinor = bankMinor - bookMinor;
  return { ok: true, isChequeMatch, allowedDays, gapDays, bankMinor, bookMinor, diffMinor };
}

export class BankMatchError extends Error {
  constructor(public code: string, public status: number, message: string, public details?: Record<string, unknown>) {
    super(message);
  }
}

export type BankMatchInput = {
  tenantId: string;
  userId: string;
  statementId: string;
  lineId: string;
  journalEntryId: string;
  journalLineId: string;
  /** Post a non-tying amount as a stated adjustment against this account, with this reason. */
  difference?: { accountId: string; reason: string };
};

const sameId = (a: unknown, b: unknown) => String((a as any)?._id ?? a) === String((b as any)?._id ?? b);

export async function matchBankLine(input: BankMatchInput) {
  const { tenantId } = input;
  for (const id of [input.statementId, input.lineId, input.journalEntryId, input.journalLineId]) {
    if (!mongoose.isValidObjectId(id)) throw new BankMatchError("INVALID_ID", 400, "Pick one statement line and one journal line.");
  }
  if (input.difference && (!mongoose.isValidObjectId(input.difference.accountId) || !input.difference.reason?.trim())) {
    throw new BankMatchError("DIFFERENCE_INVALID", 400, "A difference needs an account and a reason.");
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const statement = await BankStatement.findOne({ _id: input.statementId, tenantId }).session(session);
    const sLine = statement?.lineIds.find((l: any) => sameId(l._id, input.lineId));
    const entry = await JournalEntry.findOne({ _id: input.journalEntryId, tenantId }).session(session);
    const jLine = entry?.lineIds.find((l: any) => sameId(l._id, input.journalLineId));
    if (!statement || !sLine) throw new BankMatchError("NOT_FOUND", 404, "Statement line not found.");
    if (!entry || !jLine) throw new BankMatchError("NOT_FOUND", 404, "Journal line not found.");

    // Lock first: nothing is written for a locked period, on either side.
    await assertTransactionNotLocked(tenantId, "banking", sLine.date);
    await assertTransactionNotLocked(tenantId, "banking", entry.header?.date);

    if (sLine.isReconciled || (jLine as any).reconciled) throw new BankMatchError("ALREADY_RECONCILED", 409, "One of these lines is already reconciled.");
    if (entry.status !== DOCUMENT_STATUS.POSTED) throw new BankMatchError("JOURNAL_NOT_POSTED", 422, "Only a posted journal can be matched with the bank.");
    const bankAccountId = statement.header.journalId;
    if (!sameId(jLine.accountId, bankAccountId)) {
      throw new BankMatchError("ACCOUNT_MISMATCH", 422, "The journal line is not on this statement's bank account.");
    }

    const windows = await getBankMatchWindows(tenantId, session);
    const ruleCheck = evaluateBankMatchRules({
      statementLine: sLine,
      journalHeader: entry.header,
      journalLine: jLine,
      windows,
    });
    if ("code" in ruleCheck) {
      throw new BankMatchError(ruleCheck.code, 422, ruleCheck.message, ruleCheck.details);
    }

    const { diffMinor } = ruleCheck;
    let adjustment: { _id: unknown } | null = null;
    if (diffMinor !== 0) {
      if (!input.difference) {
        throw new BankMatchError("AMOUNT_MISMATCH", 422, `The amounts differ by ${(Math.abs(diffMinor) / 100).toFixed(2)}. Post the difference with an account and a reason, or pick another line.`, { differenceMinor: diffMinor });
      }
      const other = await Account.findOne({ _id: input.difference.accountId, tenantId }, "_id", { session }).lean();
      if (!other) throw new BankMatchError("DIFFERENCE_INVALID", 400, "The difference account is not in this workspace.");
      const amount = Math.abs(diffMinor) / 100;
      const bankDebit = diffMinor > 0;
      const label = `Bank difference: ${input.difference.reason.trim()}`;
      adjustment = await createPostedJournalEntry({
        tenantId,
        origin: "banking",
        voucherType: "journal",
        header: { journalType: "bank", date: new Date(sLine.date), ref: sLine.payment_ref },
        lineIds: [
          // the adjustment's bank line is part of this match, so it is reconciled with it
          { accountId: bankAccountId, debit: bankDebit ? amount : 0, credit: bankDebit ? 0 : amount, label, reconciled: true },
          { accountId: other._id, debit: bankDebit ? 0 : amount, credit: bankDebit ? amount : 0, label },
        ],
        createdBy: input.userId,
      }, tx);
    }

    sLine.isReconciled = true;
    (jLine as any).reconciled = true;
    await statement.save({ session });
    await entry.save({ session });
    return { success: true, differenceMinor: diffMinor, adjustmentJournalId: adjustment ? String(adjustment._id) : null };
  });
}
