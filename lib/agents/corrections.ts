import mongoose from "mongoose";
import connectDB from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { propose } from "@/lib/agents/proposals";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";
import type { LedgerPreviewLine } from "@/components/patterns/LedgerDrawer";

export interface CorrectionInput {
  journalId: string;
  instruction: string;
  replacementAccountId?: string;
  replacementRef?: string;
}

export interface CorrectionProposalResult {
  proposalId: string;
  attentionItemId: string;
  periodAdjusted: boolean;
  reversalDate: string;
  reversalLines: LedgerPreviewLine[];
  replacementLines: LedgerPreviewLine[];
}

/**
 * W7 / X-08 / GT-F: proposes an immutable journal correction — never deletes or edits a posted
 * entry in place. Builds a side-by-side reversal + replacement proposal for human sign-off.
 */
export async function proposeJournalCorrection(
  tenantId: string,
  actor: KernelActor,
  input: CorrectionInput,
): Promise<CorrectionProposalResult> {
  if (!mongoose.isValidObjectId(input.journalId)) throw new Error("Invalid journalId");
  if (!input.instruction?.trim()) throw new Error("instruction is required");
  await connectDB();

  const orig = await JournalEntry.findOne({
    _id: input.journalId,
    tenantId,
    status: DOCUMENT_STATUS.POSTED,
    isReversed: { $ne: true },
  }).lean<Record<string, any> | null>();
  if (!orig) throw new Error("Posted, non-reversed journal entry not found");

  const origLines: Array<Record<string, any>> = orig.lineIds ?? [];
  const acctIds = origLines.map((l) => l.accountId).filter(Boolean);
  if (input.replacementAccountId && mongoose.isValidObjectId(input.replacementAccountId)) {
    acctIds.push(new mongoose.Types.ObjectId(input.replacementAccountId));
  }
  const accts = await Account.find({ _id: { $in: acctIds }, tenantId })
    .select("_id code name accountName")
    .lean<Array<Record<string, any>>>();
  const acctName = (id: unknown) => {
    const a = accts.find((x) => String(x._id) === String(id));
    return a ? `${a.code ? `${a.code} ` : ""}${a.accountName ?? a.name}` : String(id);
  };

  let periodAdjusted = false;
  let effectiveDate = new Date(orig.header?.date ?? Date.now());
  try {
    await assertFiscalYearsOpen(tenantId, [effectiveDate]);
  } catch {
    effectiveDate = new Date();
    periodAdjusted = true;
    await assertFiscalYearsOpen(tenantId, [effectiveDate]);
  }

  const reversalLines: LedgerPreviewLine[] = origLines.map((l) => ({
    accountName: acctName(l.accountId),
    debitMinor: Math.round(Number(l.credit ?? 0) * 100),
    creditMinor: Math.round(Number(l.debit ?? 0) * 100),
    narration: `Reverse ${orig.header?.name ?? ""}`,
  }));

  const replacementLineDocs = origLines.map((l, idx) => {
    const nextAcctId =
      idx === 0 && input.replacementAccountId && mongoose.isValidObjectId(input.replacementAccountId)
        ? input.replacementAccountId
        : String(l.accountId);
    return {
      accountId: nextAcctId,
      label: input.instruction.trim(),
      debit: Number(l.debit ?? 0),
      credit: Number(l.credit ?? 0),
    };
  });

  const replacementLines: LedgerPreviewLine[] = replacementLineDocs.map((l) => ({
    accountName: acctName(l.accountId),
    debitMinor: Math.round(l.debit * 100),
    creditMinor: Math.round(l.credit * 100),
    narration: input.instruction.trim(),
  }));

  const amountMinor = reversalLines.reduce((s, l) => s + l.debitMinor, 0);
  const reverseRef = `Reversal of ${orig.header?.name ?? input.journalId}: ${input.instruction.slice(0, 60)}`;
  const replacementRef = input.replacementRef ?? `Corrected ${orig.header?.name ?? ""}: ${input.instruction.slice(0, 60)}`;

  const { proposal, attentionItem } = await propose({
    tenantId,
    agentId: "expense-agent",
    kind: "transition",
    params: {
      docType: "finance.journal",
      docId: String(orig._id),
      action: "correct",
      reverseDate: effectiveDate.toISOString(),
      reverseRef,
      replacement: {
        voucherType: orig.voucherType ?? "journal",
        origin: orig.origin ?? "manual",
        header: { date: effectiveDate.toISOString(), journalType: orig.header?.journalType ?? "general", ref: replacementRef },
        lineIds: replacementLineDocs,
      },
    },
    subject: { type: "finance.journal", id: String(orig._id), label: `Correct ${orig.header?.name ?? "Journal"}` },
    amountMinor,
    confidence: 0.9,
    severity: "warn",
    requestedBy: actor.id,
    preview: {
      summary: `Reverse ${orig.header?.name ?? "entry"} & post correction`,
      reason: `${input.instruction}${periodAdjusted ? " (original period locked; posting adjustment in open period)" : ""}`,
      evidence: [
        { label: `Reverses posted ${orig.header?.name ?? String(orig._id)}` },
        { label: periodAdjusted ? "Original FY locked -> open period reversal" : "Same-period immutable reversal + replacement" },
      ],
      reversalLines,
      replacementLines,
      posting: replacementLines,
      periodAdjusted,
      amountMinor,
    },
  });

  return {
    proposalId: String(proposal._id),
    attentionItemId: String(attentionItem._id),
    periodAdjusted,
    reversalDate: effectiveDate.toISOString().slice(0, 10),
    reversalLines,
    replacementLines,
  };
}

