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
import {
  acknowledgeFlag,
  evaluateJournal,
  guardJournal,
  loadGuardFacts,
  postingGuardMode,
  postingRuleError,
  toMinor,
  type GuardResult,
  type JournalDraft,
  type JournalOrigin,
  type PostingGuardMode,
  type RuleAcknowledgement,
  type RuleViolation,
} from "@/lib/accounting/postingGuard";

type JournalType = "sale" | "purchase" | "cash" | "bank" | "general";

type JournalHeaderInput = {
  name?: string;
  date?: Date;
  ref?: string;
  chequeNumber?: string;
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
  /** ACC-05: the module writing the journal; derived from the voucher/journal type when omitted. */
  origin?: JournalOrigin;
  reversedEntryId?: string | mongoose.Types.ObjectId;
  /** §67.10 D2: the payroll run (`Payroll._id`) a payroll journal posts. */
  payrollRunId?: string | mongoose.Types.ObjectId;
};

export type CreateJournalOptions = {
  /** Emit `journal.posted` for a posted journal (default true). */
  emitEvent?: boolean;
  /** Agent drafts: hard violations block even a draft in enforce mode (AT-20). */
  strictDraft?: boolean;
  /** Manual and agent journals: in enforce mode a soft flag holds the journal back for review. */
  reviewSoftFlags?: boolean;
};

/** Hard posting-guard violations in enforce mode (§66.3 error contract, HTTP 422). */
export class PostingRuleError extends Error {
  readonly status = 422;
  readonly body: ReturnType<typeof postingRuleError>;
  constructor(result: Pick<GuardResult, "violations">) {
    super(`POSTING_RULE_FAILED: ${result.violations.map((v) => `${v.rule}${v.line ? ` (line ${v.line})` : ""} ${v.message}`).join("; ")}`);
    this.name = "PostingRuleError";
    this.body = postingRuleError(result);
  }
}

const VOUCHER_ORIGIN: Partial<Record<string, JournalOrigin>> = {
  sales: "sales",
  purchase: "purchase",
  payment: "banking",
  receipt: "banking",
  contra: "banking",
  journal: "manual",
};
const JOURNAL_TYPE_ORIGIN: Record<JournalType, JournalOrigin> = {
  sale: "sales",
  purchase: "purchase",
  cash: "banking",
  bank: "banking",
  general: "manual",
};

export function journalOrigin(input: { origin?: string; voucherType?: string; header?: { journalType?: string } }): JournalOrigin {
  if (input.origin) return input.origin as JournalOrigin;
  return (input.voucherType && VOUCHER_ORIGIN[input.voucherType]) || JOURNAL_TYPE_ORIGIN[(input.header?.journalType as JournalType) ?? "general"] || "manual";
}

type StoredFlag = NonNullable<import("@/models/finance/JournalEntry").IJournalEntry["ruleFlags"]>[number];

/** Cleared flags stored on a journal, in the guard's acknowledgement form. */
function storedAcknowledgements(flags: StoredFlag[] | undefined): RuleAcknowledgement[] {
  return (flags ?? [])
    .filter((f) => f.clearedBy && f.reason)
    .map((f) => ({ rule: f.rule as RuleAcknowledgement["rule"], line: f.line ?? null, clearedBy: String(f.clearedBy), reason: f.reason!, clearedAt: f.clearedAt ?? new Date() }));
}

function toGuardDraft(
  journal: { header?: { date?: Date }; lineIds?: any[]; voucherType?: string; createdBy?: unknown; ruleFlags?: StoredFlag[]; payrollRunId?: unknown },
  origin: JournalOrigin,
): JournalDraft {
  return {
    date: journal.header?.date ?? new Date(),
    origin,
    voucherType: journal.voucherType,
    payrollRunId: journal.payrollRunId ? String(journal.payrollRunId) : null,
    createdBy: journal.createdBy ? String(journal.createdBy) : undefined,
    acknowledgements: storedAcknowledgements(journal.ruleFlags),
    lines: (journal.lineIds ?? []).map((l: any) => ({
      accountId: String(l.accountId?._id ?? l.accountId ?? ""),
      debitMinor: toMinor(l.debit),
      creditMinor: toMinor(l.credit),
      partyId: l.partnerId ? String(l.partnerId?._id ?? l.partnerId) : null,
    })),
  };
}

/** What the guard found, as stored on the journal: the result, and every soft flag with its clearance. */
function guardRecord(result: GuardResult & { mode: PostingGuardMode }, previous: StoredFlag[] = []) {
  const cleared = previous.filter((f) => f.clearedBy);
  const pending = result.flags.map((f: RuleViolation) => ({ rule: f.rule, line: f.line, accountId: f.accountId, message: f.message }));
  return {
    guard: { mode: result.mode, status: result.status, rules: [...result.violations, ...result.flags].map((v) => v.rule), checkedAt: new Date() },
    ruleFlags: [...cleared, ...pending],
  };
}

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

  const name =
    input.header.name ||
    (await nextJournalEntryName({
      tenantId: input.tenantId,
      voucherType: input.voucherType,
      journalType: input.header.journalType,
      session,
    }));
  const inferredTotals = inferTotals(lineIds);

  return {
    ...input,
    header: {
      ...input.header,
      ...(input.header.chequeNumber?.trim() ? { chequeNumber: input.header.chequeNumber.trim() } : {}),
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

/**
 * ACC-06: dry run of the posting guard for the journal form and agents. Writes nothing, logs nothing,
 * and reports every finding whatever the mode; `blocking`/`heldForReview` say what saving would do.
 * Line numbers refer to the lines as sent (blank form rows are skipped but keep their numbers).
 */
export async function checkJournal(input: {
  tenantId: string;
  origin: JournalOrigin;
  header?: { date?: Date | string };
  lineIds?: any[];
  voucherType?: string;
  createdBy?: string;
  id?: string;
}) {
  const existing = input.id
    ? await JournalEntry.findOne({ _id: input.id, tenantId: input.tenantId }, "status createdBy ruleFlags").lean<{ status?: string; createdBy?: unknown; ruleFlags?: StoredFlag[] }>()
    : null;
  const sent = (input.lineIds ?? []).map((line, index) => ({ line, index }));
  const keptIndexes = sent.filter((s) => sanitizeLineIds([s.line]).length).map((s) => s.index);
  const draft = toGuardDraft(
    {
      header: { date: input.header?.date ? new Date(input.header.date) : new Date() },
      lineIds: sanitizeLineIds(input.lineIds ?? []).map(normalizeLine),
      voucherType: input.voucherType,
      createdBy: existing?.createdBy ?? input.createdBy,
      ruleFlags: existing?.ruleFlags,
    },
    input.origin,
  );
  if (existing) draft.existingStatus = existing.status;
  const result = evaluateJournal(draft, await loadGuardFacts(draft, { tenantId: input.tenantId }));
  const renumber = (v: RuleViolation) => ({ ...v, line: v.line ? keptIndexes[v.line - 1] + 1 : null });
  const mode = postingGuardMode();
  return {
    status: result.status,
    violations: result.violations.map(renumber),
    flags: result.flags.map(renumber),
    mode,
    blocking: mode === "enforce" && result.status === "rejected",
    heldForReview: mode === "enforce" && result.status === "needs_review",
  };
}

export async function createJournalEntry(
  input: JournalPostingInput,
  tx: PostingTx | null = null,
  options: CreateJournalOptions = {},
) {
  const payload: Record<string, any> = await buildJournalEntryPayload(input, tx?.session ?? null);
  // ACC-05: every journal goes through the posting guard, inside the caller's transaction.
  const origin = journalOrigin(input);
  const result = await guardJournal(toGuardDraft(payload, origin), { tenantId: input.tenantId, session: tx?.session ?? null });
  const posting = requiresBalancedJournal(payload);
  if (result.blocking && (posting || options.strictDraft)) throw new PostingRuleError(result);
  Object.assign(payload, { origin }, guardRecord(result));
  if (result.mode === "enforce" && result.status === "needs_review" && posting && options.reviewSoftFlags) {
    // §66.3: a manual or agent journal with a soft flag waits as a draft until a second user clears it.
    Object.assign(payload, { status: DOCUMENT_STATUS.DRAFT, voucherStatus: VOUCHER_STATUS.DRAFT, validatedAt: undefined, ledgerUpdatedAt: undefined });
  }

  const entry = tx
    ? (await JournalEntry.create([payload], { session: tx.session }))[0]
    : await JournalEntry.create(payload);

  if (payload.voucherStatus === VOUCHER_STATUS.POSTED && options.emitEvent !== false) {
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
  options: CreateJournalOptions = {},
) {
  return createJournalEntry({
    ...input,
    status: DOCUMENT_STATUS.POSTED,
    voucherStatus: VOUCHER_STATUS.POSTED,
    approvalRequired: false,
  }, tx, options);
}

/** A journal held back for review (enforce mode, unacknowledged soft flags). */
export function isAwaitingReview(entry: { guard?: { status?: string; mode?: string }; status?: string } | null | undefined) {
  return entry?.guard?.mode === "enforce" && entry.guard.status === "needs_review" && entry.status !== DOCUMENT_STATUS.POSTED;
}

/**
 * ACC-05: the one way to change a stored journal (the journal API, payroll). A change that leaves it
 * posted or on its way to posting (validated, approval, posted) runs the guard first.
 */
export async function updateJournalEntry(
  tenantId: string,
  id: unknown,
  set: Record<string, any>,
  options: { reviewSoftFlags?: boolean; session?: mongoose.ClientSession | null } = {},
) {
  const session = options.session ?? null;
  const existing = await JournalEntry.findOne({ _id: id, tenantId }, null, { session });
  if (!existing) return null;
  const next = {
    status: set.status ?? existing.status,
    voucherStatus: set.voucherStatus ?? existing.voucherStatus,
  };
  const wasPosted = existing.status === DOCUMENT_STATUS.POSTED;
  const changesPostedState = !wasPosted || set.lineIds !== undefined || set.header !== undefined;
  if (requiresBalancedJournal(next) && changesPostedState) {
    const merged = {
      header: { ...(existing.header as any)?.toObject?.() ?? existing.header, ...(set.header ?? {}) },
      lineIds: set.lineIds ?? existing.lineIds,
      voucherType: set.voucherType ?? existing.voucherType,
      createdBy: existing.createdBy,
      ruleFlags: existing.ruleFlags,
      payrollRunId: existing.payrollRunId,
    };
    const result = await guardJournal(
      { ...toGuardDraft(merged, journalOrigin({ origin: existing.origin, voucherType: merged.voucherType, header: merged.header })), existingStatus: wasPosted ? DOCUMENT_STATUS.POSTED : undefined },
      { tenantId, session },
    );
    if (result.blocking) throw new PostingRuleError(result);
    Object.assign(set, guardRecord(result, existing.ruleFlags));
    if (result.mode === "enforce" && result.status === "needs_review" && options.reviewSoftFlags && next.status === DOCUMENT_STATUS.POSTED) {
      // Stays where it was until a second user clears the flags.
      delete set.status;
      delete set.voucherStatus;
      delete set.ledgerUpdatedAt;
      delete set.validatedAt;
      delete set.validatedBy;
    }
  }
  return JournalEntry.findOneAndUpdate({ _id: id, tenantId }, { $set: set }, { new: true, session });
}

/** A second user clears soft flags on a journal with a reason each (§66.3). */
export async function clearJournalFlags(
  tenantId: string,
  id: unknown,
  actorId: string,
  items: Array<{ rule: string; line?: number | null; reason: string }>,
) {
  const existing = await JournalEntry.findOne({ _id: id, tenantId });
  if (!existing) return null;
  const flags = (existing.ruleFlags ?? []).map((f) => ({ ...((f as any).toObject?.() ?? f) }));
  for (const item of items) {
    const flag = flags.find((f) => f.rule === item.rule && (f.line ?? null) === (item.line ?? null) && !f.clearedBy);
    if (!flag) throw new Error(`No open review flag ${item.rule}${item.line ? ` on line ${item.line}` : ""}`);
    const ack = acknowledgeFlag(flag as Pick<RuleViolation, "rule" | "line">, {
      actorId,
      creatorId: existing.createdBy ? String(existing.createdBy) : undefined,
      reason: item.reason,
    });
    Object.assign(flag, { clearedBy: ack.clearedBy, reason: ack.reason, clearedAt: ack.clearedAt });
  }
  return JournalEntry.findOneAndUpdate({ _id: id, tenantId }, { $set: { ruleFlags: flags } }, { new: true });
}

/** Payroll "posted to GL": journals end posted (status and voucherStatus), through the guard when not posted yet. */
export async function markJournalsPosted(tenantId: string, ids: unknown[]) {
  for (const id of ids.filter(Boolean)) {
    await updateJournalEntry(tenantId, id, {
      status: DOCUMENT_STATUS.POSTED,
      voucherStatus: VOUCHER_STATUS.POSTED,
      ledgerUpdatedAt: new Date(),
    });
  }
}
