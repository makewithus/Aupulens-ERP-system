import mongoose from "mongoose";
import TaxCase, { type ITaxCase } from "@/models/finance/TaxCase";
import Account from "@/models/finance/Account";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { appendAudit } from "@/lib/audit/chain";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";

function resolveAccountElement(acct: { accountClass?: string; element?: string }): string | undefined {
  if (acct.accountClass && isAccountClassId(acct.accountClass)) {
    return getAccountClass(acct.accountClass).element;
  }
  return acct.element;
}

/**
 * §67.18.1 (GT-TAX-01 / Guard I-24):
 * Tracks tax scrutiny notices, Ind AS 37 / AS 29 assessments (probable provision vs possible contingent note),
 * statutory appeal pre-deposits under protest (asset class `deposit`), DRC-03 settlements, and appeal outcomes.
 */

export class TaxCaseError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TaxCaseError";
  }
}

export async function createTaxCase(
  tenantId: string,
  input: {
    caseNumber: string;
    authority: "GST" | "INCOME_TAX";
    periodLabel: string;
    noticeType: "scrutiny" | "scn" | "demand_order";
    taxMinor: number;
    interestMinor?: number;
    penaltyMinor?: number;
    replyDueDate?: Date;
    notes?: string;
    userId: string;
  },
): Promise<ITaxCase> {
  const doc = await TaxCase.create({
    tenantId,
    caseNumber: input.caseNumber,
    authority: input.authority,
    periodLabel: input.periodLabel,
    noticeType: input.noticeType,
    taxMinor: input.taxMinor,
    interestMinor: input.interestMinor ?? 0,
    penaltyMinor: input.penaltyMinor ?? 0,
    createdBy: input.userId,
    replyDueDate: input.replyDueDate,
    notes: input.notes,
  });
  return doc.toObject();
}

export async function assessTaxCase(
  tenantId: string,
  caseId: string,
  input: {
    probableTaxMinor: number;
    probablePenaltyMinor?: number;
    provisionExpenseAccountId?: string;
    provisionAccountId?: string;
    date?: Date;
    userId?: string;
  },
): Promise<ITaxCase> {
  return runFinancialTransaction(async (tx) => {
    const existing = await TaxCase.findOne({ _id: caseId, tenantId }).session(tx.session);
    if (!existing) throw new TaxCaseError(404, "TAX_CASE_NOT_FOUND", "Tax case not found.");
    if (input.probableTaxMinor < 0 || input.probableTaxMinor > existing.taxMinor) {
      throw new TaxCaseError(400, "INVALID_PROBABLE_AMOUNT", "Probable tax must sit between 0 and total demand tax.");
    }

    const ratio = existing.taxMinor > 0 ? input.probableTaxMinor / existing.taxMinor : 0;
    const probableInterestMinor = Math.round(existing.interestMinor * ratio);
    const probablePenaltyMinor = input.probablePenaltyMinor ?? 0;

    const possibleTax = existing.taxMinor - input.probableTaxMinor;
    const possibleInterest = existing.interestMinor - probableInterestMinor;
    const possiblePenalty = existing.penaltyMinor - probablePenaltyMinor;
    const contingentMinor = Math.max(0, possibleTax + possibleInterest + possiblePenalty);

    const prevProbableTotal =
      (existing.probableTaxMinor ?? 0) + (existing.probableInterestMinor ?? 0) + (existing.probablePenaltyMinor ?? 0);
    const nextProbableTotal = input.probableTaxMinor + probableInterestMinor + probablePenaltyMinor;
    const deltaMinor = nextProbableTotal - prevProbableTotal;

    existing.probableTaxMinor = input.probableTaxMinor;
    existing.probableInterestMinor = probableInterestMinor;
    existing.probablePenaltyMinor = probablePenaltyMinor;
    existing.contingentMinor = contingentMinor;

    // Ind AS 37 / AS 29: post incremental probable provision when provision accounts are supplied.
    if (input.provisionExpenseAccountId && input.provisionAccountId && deltaMinor > 0) {
      const amtRupees = deltaMinor / 100;
      const je = await createPostedJournalEntry(
        {
          tenantId,
          origin: "period_close",
          voucherType: VOUCHER_TYPE.JOURNAL,
          header: {
            journalType: "general",
            date: input.date ?? new Date(),
            ref: `${existing.caseNumber}-PROV`,
          },
          lineIds: [
            { accountId: input.provisionExpenseAccountId, debit: amtRupees, credit: 0, label: `${existing.caseNumber} Ind AS 37 provision` },
            { accountId: input.provisionAccountId, debit: 0, credit: amtRupees, label: `Provision for ${existing.caseNumber}` },
          ],
          createdBy: input.userId || existing.createdBy,
        },
        tx,
        { emitEvent: false },
      );
      existing.journalIds.push(je._id as mongoose.Types.ObjectId);
    }

    await existing.save({ session: tx.session });
    return existing.toObject();
  });
}

/**
 * Guard I-24: a payment tagged as a tax demand must link to an open tax case and cannot hit an expense class.
 */
export async function postTaxDemandPayment(
  tenantId: string,
  input: {
    taxCaseId?: string;
    targetAccountId: string;
    bankAccountId: string;
    amountMinor: number;
    kind: "pre_deposit" | "drc03";
    date: Date;
    userId: string;
  },
): Promise<{ taxCase: ITaxCase; journalId: string }> {
  if (!input.taxCaseId || !mongoose.isValidObjectId(input.taxCaseId)) {
    throw new TaxCaseError(422, "I_24_TAX_CASE_REQUIRED", "Guard I-24: tax demand payments must link to an active Tax Case.");
  }

  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new TaxCaseError(400, "INVALID_AMOUNT", "Tax demand payment amount must be a positive integer in paise.");
  }
  return runFinancialTransaction(async (tx) => {
    const taxCase = await TaxCase.findOne({ _id: input.taxCaseId, tenantId }).session(tx.session);
    if (!taxCase) throw new TaxCaseError(404, "TAX_CASE_NOT_FOUND", "Linked tax case does not exist.");
    if (taxCase.stage === "won" || taxCase.stage === "lost") {
      throw new TaxCaseError(409, "I_24_TAX_CASE_CLOSED", "Cannot post demand payment against a closed tax case.");
    }

    const targetAcct = await Account.findOne({ _id: input.targetAccountId, tenantId })
      .select("accountClass element name")
      .session(tx.session)
      .lean<{ accountClass?: string; element?: string; name?: string } | null>();
    if (!targetAcct) throw new TaxCaseError(404, "ACCOUNT_NOT_FOUND", "Target account not found.");
    const element = resolveAccountElement(targetAcct);
    if (element === "EXPENSE") {
      throw new TaxCaseError(
        422,
        "I_24_NO_EXPENSE_POSTING",
        "Guard I-24: pre-deposit or DRC-03 payment for an open tax case cannot post to an expense account.",
      );
    }
    if (element === "INCOME") {
      throw new TaxCaseError(
        422,
        "I_24_NO_INCOME_POSTING",
        "Guard I-24: pre-deposit or DRC-03 payment for an open tax case cannot post to an income account.",
      );
    }
    if (input.kind === "pre_deposit" && targetAcct.accountClass !== "deposit") {
      throw new TaxCaseError(
        422,
        "PRE_DEPOSIT_REQUIRES_DEPOSIT_CLASS",
        "Taxes paid under protest must post to a 'deposit' class account.",
      );
    }

    const amtRupees = input.amountMinor / 100;
    const je = await createPostedJournalEntry(
      {
        tenantId,
        origin: "tax",
        voucherType: VOUCHER_TYPE.PAYMENT,
        header: {
          journalType: "bank",
          date: input.date,
          ref: `${taxCase.caseNumber}-${input.kind.toUpperCase()}`,
        },
        lineIds: [
          { accountId: input.targetAccountId, debit: amtRupees, credit: 0, label: `${taxCase.caseNumber} ${input.kind}` },
          { accountId: input.bankAccountId, debit: 0, credit: amtRupees, label: `Bank payment ${taxCase.caseNumber}` },
        ],
        createdBy: input.userId,
      },
      tx,
      { emitEvent: false },
    );

    if (input.kind === "pre_deposit") {
      taxCase.preDepositMinor += input.amountMinor;
      taxCase.stage = "appealed";
    } else {
      taxCase.drc03PaidMinor += input.amountMinor;
      if (taxCase.contingentMinor === 0) taxCase.stage = "settled";
    }
    taxCase.journalIds.push(je._id as mongoose.Types.ObjectId);
    await taxCase.save({ session: tx.session });

    await appendAudit({
      tenantId,
      objectType: "tax_case",
      objectId: taxCase._id,
      action: input.kind,
      actor: { kind: "user", id: input.userId },
      docNumber: taxCase.caseNumber,
      after: { amountMinor: input.amountMinor, journalId: String(je._id), stage: taxCase.stage },
      session: tx.session,
    });

    return { taxCase: taxCase.toObject(), journalId: String(je._id) };
  });
}

export async function resolveTaxCaseOutcome(
  tenantId: string,
  caseId: string,
  outcome: "won" | "lost",
  input: { targetAccountId: string; depositAccountId: string; date: Date; userId: string },
): Promise<{ taxCase: ITaxCase; journalId: string | null }> {
  return runFinancialTransaction(async (tx) => {
    const taxCase = await TaxCase.findOne({ _id: caseId, tenantId }).session(tx.session);
    if (!taxCase) throw new TaxCaseError(404, "TAX_CASE_NOT_FOUND", "Tax case not found.");

    let journalId: string | null = null;
    if (taxCase.preDepositMinor > 0) {
      const targetExists = await Account.exists({ _id: input.targetAccountId, tenantId }).session(tx.session);
      if (!targetExists) throw new TaxCaseError(404, "ACCOUNT_NOT_FOUND", "Target account not found.");
      const amtRupees = taxCase.preDepositMinor / 100;
      const je = await createPostedJournalEntry(
        {
          tenantId,
          origin: "tax",
          voucherType: VOUCHER_TYPE.JOURNAL,
          header: { journalType: "general", date: input.date, ref: `${taxCase.caseNumber}-APPEAL-${outcome.toUpperCase()}` },
          lineIds: [
            {
              accountId: input.targetAccountId,
              debit: amtRupees,
              credit: 0,
              label: outcome === "won" ? "Tax refund receivable on appeal win" : "Set off pre-deposit against demand provision",
            },
            {
              accountId: input.depositAccountId,
              debit: 0,
              credit: amtRupees,
              label: `Clear deposit ${taxCase.caseNumber}`,
            },
          ],
          createdBy: input.userId,
        },
        tx,
        { emitEvent: false },
      );
      journalId = String(je._id);
      taxCase.journalIds.push(je._id as mongoose.Types.ObjectId);
      if (outcome === "won") {
        taxCase.refundReceivableMinor = taxCase.preDepositMinor;
      }
      taxCase.preDepositMinor = 0;
    }

    if (outcome === "won") taxCase.contingentMinor = 0;
    taxCase.stage = outcome;
    await taxCase.save({ session: tx.session });
    return { taxCase: taxCase.toObject(), journalId };
  });
}

