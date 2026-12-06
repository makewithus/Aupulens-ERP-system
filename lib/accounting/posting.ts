import type mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import {
  DOCUMENT_STATUS,
  VOUCHER_STATUS,
  VOUCHER_TYPE_PREFIX,
  type VoucherStatus,
  type VoucherType,
} from "@/lib/constants/statuses";
import {
  getJournalLineTotals,
  requiresBalancedJournal,
  validateJournalLinesForPosting,
} from "@/lib/accounting/journal-validation";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";
import type { JournalOrigin } from "@/lib/accounting/classes/registry";
import { inferOrigin, runPostingGuard, toGuardLines } from "@/lib/accounting/postingGuardRunner";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { writeAccountingAudit, type AuditSource } from "@/lib/accounting/audit";

type JournalType = "sale" | "purchase" | "cash" | "bank" | "general";

type JournalHeaderInput = {
  name?: string;
  date?: Date;
  ref?: string;
  journalType: JournalType;
};

export type JournalPostingInput = {
  tenantId: string;
  header: JournalHeaderInput;
  lineIds: any[];
  totals?: {
    currencyId?: string;
    amountUntaxed?: number;
    amountTax?: number;
    amountTotal?: number;
  };
  status?: string;
  voucherType?: VoucherType;
  voucherStatus?: VoucherStatus;
  approvalRequired?: boolean;
  validatedAt?: Date;
  validatedBy?: string | mongoose.Types.ObjectId;
  ledgerUpdatedAt?: Date;
  createdBy?: string | mongoose.Types.ObjectId;
  /** Which service posts this journal; drives the posting guard (§66.3 H-05). Inferred from the voucher type when omitted. */
  origin?: JournalOrigin;
  /** Payroll run that produced this journal (§67.10 D2). */
  payrollRunId?: string;
  /** Who is behind the write, for the audit trail. Defaults to user for manual journals, rule for module postings. */
  auditSource?: AuditSource;
  requestId?: string;
};

/** C-21: an open transaction. Writes join `session`; post-commit side effects (events) queue in `afterCommit`. */
export type PostingTx = {
  session: mongoose.ClientSession;
  afterCommit: Array<() => Promise<void>>;
};

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

export function sanitizeLineIds(lines: any[] = []) {
  return lines
    .map((line: any) => {
      const cleaned = { ...line };
      if (cleaned.accountId === "") delete cleaned.accountId;
      if (cleaned.partnerId === "") delete cleaned.partnerId;
      if (cleaned.taxId === "") delete cleaned.taxId;
      if (cleaned.sourceId === "") delete cleaned.sourceId;
      return cleaned;
    })
    .filter((line: any) => {
      const hasAccount = !!line.accountId;
      const hasPartner = !!line.partnerId;
      const hasLabel = !!line.label && String(line.label).trim() !== "";
      const hasDebit = !!line.debit && Number(line.debit) !== 0;
      const hasCredit = !!line.credit && Number(line.credit) !== 0;
      return hasAccount || hasPartner || hasLabel || hasDebit || hasCredit;
    });
}

export function normalizeLine(line: any) {
  const debit = roundCurrency(Number(line.debit) || 0);
  const credit = roundCurrency(Number(line.credit) || 0);

  return {
    ...line,
    debit,
    credit,
  };
}

function inferTotals(lines: any[]) {
  const totals = getJournalLineTotals(lines);
  const total = roundCurrency(Math.max(totals.debit, totals.credit));

  return {
    amountUntaxed: total,
    amountTax: 0,
    amountTotal: total,
  };
}

export async function nextJournalEntryName({
  tenantId,
  voucherType,
  journalType,
  session = null,
}: {
  tenantId: string;
  voucherType?: VoucherType;
  journalType: JournalType;
  session?: mongoose.ClientSession | null;
}) {
  const prefix = voucherType
    ? VOUCHER_TYPE_PREFIX[voucherType]
    : journalType.slice(0, 3).toUpperCase();
  const countFilter: Record<string, any> = { tenantId };

  if (voucherType) {
    countFilter.voucherType = voucherType;
  } else {
    countFilter["header.journalType"] = journalType;
  }

  const count = await JournalEntry.countDocuments(countFilter).session(session);
  // C-46: count + 1 alone gave concurrent postings the same name (E11000). The counter hands out distinct numbers
  // atomically and outside any transaction (an aborted posting leaves a gap); seeding it with max(seq, count) keeps
  // the existing numbering, and the loop skips names already taken (deleted journals, older numbering).
  const key = `journal:${voucherType ? `vt:${voucherType}` : `jt:${journalType}`}`;
  const year = new Date().getFullYear();
  for (;;) {
    const name = `${prefix}/${year}/${String(await getNextSequenceAtLeast(tenantId, key, count)).padStart(4, "0")}`;
    if (!(await JournalEntry.exists({ tenantId, "header.name": name }).session(session))) return name;
  }
}

export async function buildJournalEntryPayload(input: JournalPostingInput, session: mongoose.ClientSession | null = null) {
  const voucherStatus = input.voucherStatus || VOUCHER_STATUS.DRAFT;
  const status =
    voucherStatus === VOUCHER_STATUS.POSTED
      ? DOCUMENT_STATUS.POSTED
      : input.status || DOCUMENT_STATUS.DRAFT;
  const lineIds = sanitizeLineIds(input.lineIds || []).map(normalizeLine);

  if (requiresBalancedJournal({ status, voucherStatus })) {
    const validationError = validateJournalLinesForPosting(lineIds);
    if (validationError) {
      throw new Error(validationError);
    }
  }

  const origin = input.origin ?? inferOrigin({ voucherType: input.voucherType, header: input.header });
  const name =
    input.header.name ||
    (await nextJournalEntryName({
      tenantId: input.tenantId,
      voucherType: input.voucherType,
      journalType: input.header.journalType,
      session,
    }));
  const inferredTotals = inferTotals(lineIds);

  // ACC-05: every journal posted through this service passes the posting guard.
  const guard = status === DOCUMENT_STATUS.POSTED
    ? await runPostingGuard(
        input.tenantId,
        {
          date: input.header.date || new Date(),
          origin,
          voucherType: input.voucherType,
          createdBy: input.createdBy ? String(input.createdBy) : null,
          payrollRunId: input.payrollRunId,
          lines: toGuardLines(lineIds),
        },
        { session, journalName: name },
      )
    : null;

  return {
    ...input,
    origin,
    ruleFlags: guard?.flags ?? [],
    header: {
      ...input.header,
      name,
      date: input.header.date || new Date(),
    },
    voucherStatus,
    status,
    approvalRequired: input.approvalRequired || false,
    validatedAt:
      input.validatedAt ||
      (voucherStatus === VOUCHER_STATUS.POSTED ? new Date() : undefined),
    ledgerUpdatedAt:
      input.ledgerUpdatedAt ||
      (status === DOCUMENT_STATUS.POSTED ? new Date() : undefined),
    lineIds,
    totals: {
      ...inferredTotals,
      ...input.totals,
      amountUntaxed: roundCurrency(
        Number(input.totals?.amountUntaxed ?? inferredTotals.amountUntaxed),
      ),
      amountTax: roundCurrency(Number(input.totals?.amountTax || 0)),
      amountTotal: roundCurrency(
        Number(input.totals?.amountTotal ?? inferredTotals.amountTotal),
      ),
    },
    tenantId: input.tenantId,
  };
}

/** Writes the journal and its audit record atomically: joins the caller's transaction or opens its own. */
export async function createJournalEntry(
  input: JournalPostingInput,
  tx: PostingTx | null = null,
) {
  return tx ? insertJournalEntry(input, tx) : runFinancialTransaction((own) => insertJournalEntry(input, own));
}

async function insertJournalEntry(input: JournalPostingInput, tx: PostingTx | null) {
  const { auditSource, requestId, ...journal } = input;
  const payload = await buildJournalEntryPayload(journal, tx?.session ?? null);
  const entry = tx
    ? (await JournalEntry.create([payload], { session: tx.session }))[0]
    : await JournalEntry.create(payload);

  // Companies (Accounts) Rules audit trail: one append-only record per journal, in the same transaction.
  await writeAccountingAudit(
    {
      tenantId: input.tenantId,
      entityType: "JournalEntry",
      entityId: entry._id,
      action: payload.status === DOCUMENT_STATUS.POSTED ? "posted" : "created",
      actorId: input.createdBy,
      source: auditSource ?? (payload.origin === "manual" ? "user" : "rule"),
      after: entry,
      requestId,
    },
    tx?.session,
  );

  if (payload.voucherStatus === VOUCHER_STATUS.POSTED) {
    // Additive (docs/ai/BRIEF-02-BATCH-A.md B.2) — see lib/aiRuntime/runtime/safeEmit.ts
    // for why this can never throw or break an existing caller of this function.
    const emit = () => safeEmitEvent(input.tenantId, "journal.posted", { journalEntryId: String(entry._id) });
    // C-21: inside a transaction, emit only after commit so an aborted attempt never announces a journal.
    if (tx) tx.afterCommit.push(emit);
    else await emit();
  }

  return entry;
}

export async function createPostedJournalEntry(
  input: Omit<JournalPostingInput, "status" | "voucherStatus"> & {
    voucherType: VoucherType;
  },
  tx: PostingTx | null = null,
) {
  return createJournalEntry({
    ...input,
    status: DOCUMENT_STATUS.POSTED,
    voucherStatus: VOUCHER_STATUS.POSTED,
    approvalRequired: false,
  }, tx);
}
