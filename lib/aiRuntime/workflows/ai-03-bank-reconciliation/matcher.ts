import connectDB from "@/lib/db";
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import BankStatement from "@/models/finance/BankStatement";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { evaluateBankMatchRules, getBankMatchWindows } from "@/lib/accounting/bankReconcile";
import { toMinor } from "@/lib/accounting/postingGuard";

/**
 * The bank matcher (docs/ai/BRIEF-02-BATCH-A.md AI-03). A NEW, separate engine from
 * `lib/accounting/matching.ts` (which is PO↔invoice 3-way matching, a different scope —
 * confirmed in docs/ai/SYSTEM_INVENTORY.md; deliberately not overloaded here, per the brief's
 * explicit instruction).
 *
 * Ledger candidates come from posted `JournalEntry` lines against the `Account` a
 * `BankStatement` is linked to (`BankStatement.header.journalId` → `Account`, confirmed the
 * real link in this schema). Real payments are recorded as posted journal entries
 * (`lib/accounting/payments.ts`); that's what a bank line actually reconciles against.
 */

export interface BankLineSubject {
  bankStatementId: string;
  lineId: string;
  date: Date;
  amount: number;
  paymentRef: string;
  chequeNumber?: string;
  partnerId?: string;
}

export interface ExactMatchCandidate {
  journalEntryId: string;
  journalLineId: string;
  amount: number;
  date: Date;
  label: string;
  chequeNumber?: string;
}

function withinDateWindow(a: Date, b: Date, days: number): boolean {
  const diffMs = Math.abs(new Date(a).getTime() - new Date(b).getTime());
  return diffMs <= days * 86_400_000;
}

/**
 * Pass 1 — deterministic exact match using the tenant's configured regular/cheque date
 * windows (`AccountingSettings.banking`), cheque number matching, sign direction (deposit vs
 * withdrawal) and exact integer-paise equality (`0` tolerance).
 * Returns every candidate found; `AI-03` only auto-reconciles when both sides are 1-to-1 unique.
 */
export async function findExactMatches(
  tenantId: string,
  bankAccountId: mongoose.Types.ObjectId,
  bankLine: BankLineSubject,
): Promise<ExactMatchCandidate[]> {
  await connectDB();
  if (toMinor(bankLine.amount) === 0) return [];

  const windows = await getBankMatchWindows(tenantId);
  const maxDays = Math.max(windows.regularDays, windows.chequeDays);
  const bankTime = new Date(bankLine.date).getTime();
  // Add a 1-day query buffer and let evaluateBankMatchRules apply the exact window check per line.
  const minDate = new Date(bankTime - (maxDays + 1) * 86_400_000);
  const maxDate = new Date(bankTime + (maxDays + 1) * 86_400_000);

  const entries = await JournalEntry.find({
    tenantId,
    status: DOCUMENT_STATUS.POSTED,
    "header.date": { $gte: minDate, $lte: maxDate },
    lineIds: { $elemMatch: { accountId: bankAccountId, reconciled: { $ne: true } } },
  }).lean();

  const candidates: ExactMatchCandidate[] = [];
  for (const entry of entries) {
    if (!entry.header?.date) continue;

    for (const line of entry.lineIds ?? []) {
      if (String(line.accountId) !== String(bankAccountId)) continue;
      if (line.reconciled) continue;

      const check = evaluateBankMatchRules({
        statementLine: bankLine,
        journalHeader: entry.header,
        journalLine: line,
        windows,
      });
      if (!check.ok || check.diffMinor !== 0) continue;

      candidates.push({
        journalEntryId: String(entry._id),
        journalLineId: String((line as { _id?: mongoose.Types.ObjectId })._id),
        amount: Math.abs(bankLine.amount),
        date: entry.header.date,
        label: line.label ?? entry.header?.name ?? "",
        ...(entry.header.chequeNumber ? { chequeNumber: entry.header.chequeNumber } : {}),
      });
    }
  }
  return candidates;
}

export type BankLineClassification =
  | "bank_fee"
  | "interest"
  | "internal_transfer"
  | "unknown_ar_side"
  | "unknown";

const FEE_KEYWORDS = ["fee", "charge", "commission", "penalty", "service tax on bank"];
const INTEREST_KEYWORDS = ["interest"];

/** Pass 3 — classify what neither Pass 1 nor Pass 2 could resolve. Deterministic keyword +
 *  cross-account heuristics, no model call. */
export async function classifyUnresolvedLine(
  tenantId: string,
  bankLine: BankLineSubject,
  excludeBankStatementId: string,
): Promise<BankLineClassification> {
  const ref = (bankLine.paymentRef ?? "").toLowerCase();

  if (FEE_KEYWORDS.some((k) => ref.includes(k))) return "bank_fee";
  if (INTEREST_KEYWORDS.some((k) => ref.includes(k))) return "interest";

  // Internal transfer: an opposite-signed, exact-paise, unreconciled line on a
  // DIFFERENT BankStatement within the tenant's regular matching date window.
  await connectDB();
  const windows = await getBankMatchWindows(tenantId);
  const targetMinor = toMinor(bankLine.amount);
  const candidates = await BankStatement.find({
    tenantId,
    _id: { $ne: excludeBankStatementId },
  }).lean();
  for (const stmt of candidates) {
    for (const line of stmt.lineIds ?? []) {
      if (line.isReconciled) continue;
      if (toMinor(line.amount) + targetMinor !== 0) continue;
      if (!withinDateWindow(line.date, bankLine.date, windows.regularDays)) continue;
      return "internal_transfer";
    }
  }

  // A bank line tagged with a Customer partnerId that we can't explain from Finance-side
  // records almost certainly belongs to the Sales module's Payment/SalesInvoice system —
  // explicitly out of scope for Batch A (A.1). Report, don't guess.
  if (bankLine.partnerId) return "unknown_ar_side";

  return "unknown";
}
