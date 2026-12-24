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

export async function matchBankLine(
  input: BankMatchInput,
  outerTx: { session: mongoose.ClientSession | null; afterCommit: Array<() => Promise<void>> } | null = null,
) {
  const { tenantId } = input;
  for (const id of [input.statementId, input.lineId, input.journalEntryId, input.journalLineId]) {
    if (!mongoose.isValidObjectId(id)) throw new BankMatchError("INVALID_ID", 400, "Pick one statement line and one journal line.");
  }
  if (input.difference && (!mongoose.isValidObjectId(input.difference.accountId) || !input.difference.reason?.trim())) {
    throw new BankMatchError("DIFFERENCE_INVALID", 400, "A difference needs an account and a reason.");
  }

  const run = async (tx: { session: mongoose.ClientSession | null; afterCommit: Array<() => Promise<void>> } | null) => {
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
      }, tx?.session ? { session: tx.session, afterCommit: tx.afterCommit } : null);
    }

    sLine.isReconciled = true;
    sLine.journalEntryId = entry._id as mongoose.Types.ObjectId;
    (jLine as any).reconciled = true;
    await statement.save({ session });
    await entry.save({ session });
    return { success: true, differenceMinor: diffMinor, adjustmentJournalId: adjustment ? String(adjustment._id) : null };
  };

  return outerTx ? run(outerTx) : runFinancialTransaction((tx) => run(tx));
}

export interface ManyToOneMatchInput {
  tenantId: string;
  userId: string;
  statementId: string;
  lineId: string;
  targets: Array<{ journalEntryId: string; journalLineId: string }>;
}

/**
 * Stage 6 Batch 6D (AIN-02 / EXP-AT-003): atomically match one bank statement line against
 * 1..N posted journal lines on the same bank account whose signed sum equals the statement line
 * to the paisa, refusing closed periods and cross-partner mismatches.
 */
export async function reconcileBankLineManyToOne(input: ManyToOneMatchInput) {
  const { tenantId } = input;
  if (!mongoose.isValidObjectId(input.statementId) || !mongoose.isValidObjectId(input.lineId)) {
    throw new BankMatchError("INVALID_ID", 400, "Invalid statementId or lineId.");
  }
  if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > 5) {
    throw new BankMatchError("INVALID_TARGETS", 400, "Provide 1 to 5 journal line targets to reconcile.");
  }
  const seenKeys = new Set<string>();
  for (const t of input.targets) {
    if (!mongoose.isValidObjectId(t.journalEntryId) || !mongoose.isValidObjectId(t.journalLineId)) {
      throw new BankMatchError("INVALID_ID", 400, "Invalid journal target id.");
    }
    const k = `${t.journalEntryId}:${t.journalLineId}`;
    if (seenKeys.has(k)) throw new BankMatchError("DUPLICATE_TARGET", 400, "Duplicate journal line in many-to-one match.");
    seenKeys.add(k);
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const statement = await BankStatement.findOne({ _id: input.statementId, tenantId }).session(session);
    const sLine = statement?.lineIds.find((l: any) => sameId(l._id, input.lineId));
    if (!statement || !sLine) throw new BankMatchError("NOT_FOUND", 404, "Statement line not found.");
    if (sLine.isReconciled) throw new BankMatchError("ALREADY_RECONCILED", 409, "Statement line is already reconciled.");

    await assertTransactionNotLocked(tenantId, "banking", sLine.date);
    const windows = await getBankMatchWindows(tenantId, session);
    const bankAccountId = statement.header.journalId;
    const entryMap = new Map<string, any>();

    let totalBookMinor = 0;
    const ledgerPartners = new Set<string>();

    for (const t of input.targets) {
      let entry = entryMap.get(t.journalEntryId);
      if (!entry) {
        entry = await JournalEntry.findOne({ _id: t.journalEntryId, tenantId }).session(session);
        if (!entry) throw new BankMatchError("NOT_FOUND", 404, "Journal entry not found.");
        entryMap.set(t.journalEntryId, entry);
      }
      if (entry.status !== DOCUMENT_STATUS.POSTED) {
        throw new BankMatchError("JOURNAL_NOT_POSTED", 422, "Only posted journals can be matched with the bank.");
      }
      await assertTransactionNotLocked(tenantId, "banking", entry.header?.date);

      const jLine = entry.lineIds.find((l: any) => sameId(l._id, t.journalLineId));
      if (!jLine) throw new BankMatchError("NOT_FOUND", 404, "Journal line not found.");
      if ((jLine as any).reconciled) {
        throw new BankMatchError("ALREADY_RECONCILED", 409, "One of the journal lines is already reconciled.");
      }
      if (!sameId(jLine.accountId, bankAccountId)) {
        throw new BankMatchError("ACCOUNT_MISMATCH", 422, "Every matched journal line must belong to the statement's bank account.");
      }

      const ruleCheck = evaluateBankMatchRules({
        statementLine: sLine,
        journalHeader: entry.header,
        journalLine: jLine,
        windows,
      });
      if ("code" in ruleCheck) {
        throw new BankMatchError(ruleCheck.code, 422, ruleCheck.message, ruleCheck.details);
      }
      totalBookMinor += ruleCheck.bookMinor;

      const partner = jLine.partnerId ?? entry.lineIds.find((l: any) => l.partnerId)?.partnerId;
      if (partner) ledgerPartners.add(String(partner));
    }

    if (sLine.partnerId && ledgerPartners.size > 0 && (ledgerPartners.size > 1 || !ledgerPartners.has(String(sLine.partnerId)))) {
      throw new BankMatchError("CROSS_PARTNER_MISMATCH", 422, "Refusing cross-partner bank reconciliation match.");
    }
    if (ledgerPartners.size > 1) {
      throw new BankMatchError("CROSS_PARTNER_MISMATCH", 422, "Many-to-one batch cannot mix different partners.");
    }

    const bankMinor = toMinor(sLine.amount);
    if (bankMinor !== totalBookMinor) {
      throw new BankMatchError(
        "AMOUNT_MISMATCH",
        422,
        `Statement amount (${bankMinor}p) does not match summed journal targets (${totalBookMinor}p).`,
        { differenceMinor: bankMinor - totalBookMinor },
      );
    }

    sLine.isReconciled = true;
    sLine.journalEntryId = new mongoose.Types.ObjectId(input.targets[0].journalEntryId);
    for (const entry of entryMap.values()) {
      for (const t of input.targets) {
        if (t.journalEntryId !== String(entry._id)) continue;
        const jLine = entry.lineIds.find((l: any) => sameId(l._id, t.journalLineId));
        if (jLine) (jLine as any).reconciled = true;
      }
      await entry.save({ session });
    }
    await statement.save({ session });
    return { success: true, matchedCount: input.targets.length, differenceMinor: 0 };
  });
}

/**
 * Reverses a bank reconciliation match in one transaction when the period is open (W7 / X-01 Undo).
 */
export async function unmatchBankLine(input: {
  tenantId: string;
  statementId: string;
  lineId: string;
  targets: Array<{ journalEntryId: string; journalLineId: string }>;
}) {
  const { tenantId } = input;
  if (!mongoose.isValidObjectId(input.statementId) || !mongoose.isValidObjectId(input.lineId)) {
    throw new BankMatchError("INVALID_ID", 400, "Invalid statementId or lineId.");
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const statement = await BankStatement.findOne({ _id: input.statementId, tenantId }).session(session);
    const sLine = statement?.lineIds.find((l: any) => sameId(l._id, input.lineId));
    if (!statement || !sLine) throw new BankMatchError("NOT_FOUND", 404, "Statement line not found.");
    await assertTransactionNotLocked(tenantId, "banking", sLine.date);

    sLine.isReconciled = false;
    sLine.journalEntryId = undefined;
    const byEntry = new Map<string, string[]>();
    for (const t of input.targets) {
      if (!mongoose.isValidObjectId(t.journalEntryId)) continue;
      const arr = byEntry.get(t.journalEntryId) ?? [];
      arr.push(t.journalLineId);
      byEntry.set(t.journalEntryId, arr);
    }
    for (const [jeId, lineIds] of byEntry.entries()) {
      const entry = await JournalEntry.findOne({ _id: jeId, tenantId }).session(session);
      if (!entry) continue;
      await assertTransactionNotLocked(tenantId, "banking", entry.header?.date);
      for (const lid of lineIds) {
        const jl = entry.lineIds.find((l: any) => sameId(l._id, lid));
        if (jl) (jl as any).reconciled = false;
      }
      await entry.save({ session });
    }
    await statement.save({ session });
    return { success: true, unmatched: true };
  });
}
