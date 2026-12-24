import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { runFinancialTransaction, supportsTransactions } from "@/lib/accounting/financialTransaction";
import { ensureLedgerStoreReady, fiscalYearLabel, rebuildLedgerStore, syncLedgerStoreOnPost } from "@/lib/accounting/ledgerStore";
import { resolveDocumentDimensions } from "@/lib/org/dimensions";
import { escapeRegex } from "@/lib/utils/regex";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import {
  DOCUMENT_STATUS,
  VOUCHER_STATUS,
  VOUCHER_TYPE,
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
import { appendAudit } from "@/lib/audit/chain";
import {
  acknowledgeFlag,
  DIM_ALIAS_TO_LINE_KEY,
  evaluateJournal,
  guardJournal,
  loadGuardFacts,
  postingGuardMode,
  postingRuleError,
  resolveTenantGuardMode,
  toMinor,
  type GuardResult,
  type JournalDraft,
  type JournalOrigin,
  type PostingGuardMode,
  type RuleAcknowledgement,
  type RuleViolation,
} from "@/lib/accounting/postingGuard";
import { customersNotVendors } from "@/lib/accounting/journalParties";
import { ADJUSTMENT_REF_PREFIX, isAdjustmentRef, journalAdjustment } from "@/lib/finance/journalForm";

type JournalType = "sale" | "purchase" | "cash" | "bank" | "general" | "opening";

export { ADJUSTMENT_REF_PREFIX, isAdjustmentRef };

/** COA-09 (D16.11): a tagged adjustment marked `approvalRequired` posts only after another user approved it. */
export class AdjustmentApprovalError extends Error {
  readonly status = 409;
  readonly body = { error: "This adjustment needs approval by another user before it posts.", code: "APPROVAL_REQUIRED" };
  constructor() {
    super("APPROVAL_REQUIRED: this adjustment needs approval by another user before it posts.");
    this.name = "AdjustmentApprovalError";
  }
}
function assertAdjustmentApproved(journal: { header?: { ref?: unknown }; approvalRequired?: boolean; approvalDetails?: { approvedAt?: unknown } | null }) {
  if (journal.approvalRequired && isAdjustmentRef(journal.header?.ref) && !journal.approvalDetails?.approvedAt) throw new AdjustmentApprovalError();
}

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
  /** JRN-02: a tagged adjustment and why it was made (ADJUSTMENT_ONLY classes need both). */
  isAdjustment?: boolean;
  adjustmentReason?: string;
  /** JRN-03: the business day (YYYY-MM-DD) to reverse this journal on. */
  reverseOn?: string;
  /** ACC-05: the module writing the journal; derived from the voucher/journal type when omitted. */
  origin?: JournalOrigin;
  reversedEntryId?: string | mongoose.Types.ObjectId;
  /** §67.10 D2: the payroll run (`Payroll._id`) a payroll journal posts. */
  payrollRunId?: string | mongoose.Types.ObjectId;
  /** ACC-15: set only by lib/accounting/yearEndClose.ts on the closing journal of that fiscal year ("2025-26"). */
  closingOfFY?: string;
  /** INT-04: set only by lib/connect/postEvents.ts (AC-INT-04b). */
  rawEventId?: string | mongoose.Types.ObjectId;
  providerObjectId?: string;
  ruleVersion?: number;
  /** LED-03: postEvent() idempotency key, canonical payload hash, rule link, source trace and actor trail. */
  idempotencyKey?: string;
  payloadHash?: string;
  ruleId?: string | mongoose.Types.ObjectId;
  source?: {
    eventId?: string;
    eventType?: string;
    module?: string;
    docId?: string;
    docNumber?: string;
  };
  actors?: {
    requestedBy?: { kind: string; id: string; name?: string };
    approvedBy?: { kind: string; id: string; name?: string };
    postedBy?: { kind: string; id: string; name?: string };
  };
  proposalId?: string | mongoose.Types.ObjectId;
};

export type CreateJournalOptions = {
  /** Emit `journal.posted` for a posted journal (default true). */
  emitEvent?: boolean;
  /** Agent drafts: hard violations block even a draft in enforce mode (AT-20). */
  strictDraft?: boolean;
  /** Manual and agent journals: in enforce mode a soft flag holds the journal back for review. */
  reviewSoftFlags?: boolean;
  /** LED-03: postEvent() already enforces rule/guard checks before writing; avoid blocking valid module rules on secondary lines. */
  skipPostingRuleBlock?: boolean;
  /** Override resolved guard mode for this entry (or mark as agent-initiated so observe defaults still enforce). */
  guardMode?: PostingGuardMode;
  isAgent?: boolean;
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
  opening: "opening_balance",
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
  journal: { header?: { date?: Date; ref?: string }; lineIds?: any[]; voucherType?: string; isAdjustment?: boolean; adjustmentReason?: string | null; createdBy?: unknown; ruleFlags?: StoredFlag[]; payrollRunId?: unknown },
  origin: JournalOrigin,
): JournalDraft {
  const adjustment = journalAdjustment(journal);
  return {
    date: journal.header?.date ?? new Date(),
    origin,
    voucherType: journal.voucherType,
    payrollRunId: journal.payrollRunId ? String(journal.payrollRunId) : null,
    createdBy: journal.createdBy ? String(journal.createdBy) : undefined,
    acknowledgements: storedAcknowledgements(journal.ruleFlags),
    ...(adjustment.isAdjustment ? adjustment : {}),
    lines: (journal.lineIds ?? []).map((l: any) => ({
      accountId: String(l.accountId?._id ?? l.accountId ?? ""),
      debitMinor: toMinor(l.debit),
      creditMinor: toMinor(l.credit),
      partyId: l.partnerId ? String(l.partnerId?._id ?? l.partnerId) : null,
      ...(l.dimensions && Object.keys(l.dimensions).length ? { dimensions: l.dimensions } : {}),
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

export function normalizeLineDimensions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const mapped = DIM_ALIAS_TO_LINE_KEY[k];
    if (!mapped || v === undefined || v === null) continue;
    const str = String(v).trim();
    if (str) out[mapped] = str;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeLine(line: any) {
  const debit = roundCurrency(Number(line.debit) || 0);
  const credit = roundCurrency(Number(line.credit) || 0);
  const dimensions = normalizeLineDimensions(line.dimensions);

  return {
    ...line,
    ...(dimensions ? { dimensions } : {}),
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

/** Ephemeral placeholder assigned to unposted drafts so Counter is reserved only at post time (AT-24). */
export function makeDraftJournalName(): string {
  return `DRAFT/${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`;
}

/** A real journal name; the `DRAFT/` placeholder echoed back by a form does not count (F14). */
function explicitJournalName(...names: unknown[]): string {
  for (const n of names) {
    const s = typeof n === "string" ? n.trim() : "";
    if (s && !s.startsWith("DRAFT/")) return s;
  }
  return "";
}

export async function nextJournalEntryName({
  tenantId,
  voucherType,
  journalType,
  date = new Date(),
  session = null,
}: {
  tenantId: string;
  voucherType?: VoucherType;
  journalType: JournalType;
  date?: Date | string;
  session?: mongoose.ClientSession | null;
}) {
  const prefix = voucherType
    ? VOUCHER_TYPE_PREFIX[voucherType]
    : journalType.slice(0, 3).toUpperCase();
  const fy = fiscalYearLabel(date);
  const seriesPrefix = `${prefix}/${fy}/`;
  const countFilter: Record<string, any> = {
    tenantId,
    "header.name": new RegExp(`^${escapeRegex(seriesPrefix)}`),
  };

  if (voucherType) {
    countFilter.voucherType = voucherType;
  } else {
    countFilter["header.journalType"] = journalType;
  }

  const count = await JournalEntry.countDocuments(countFilter).session(session);
  // AT-23 / AT-24 / C-46: sequence is scoped per (series, Indian FY Apr-Mar of accounting date)
  // and runs inside the posting session so an aborted posting leaves zero gaps.
  const key = `journal:${voucherType ? `vt:${voucherType}` : `jt:${journalType}`}:fy:${fy}`;
  for (;;) {
    const seq = await getNextSequenceAtLeast(tenantId, key, count, session);
    const name = `${seriesPrefix}${String(seq).padStart(4, "0")}`;
    if (!(await JournalEntry.exists({ tenantId, "header.name": name }).session(session))) return name;
  }
}

export async function buildJournalEntryPayload(
  input: JournalPostingInput,
  _session: mongoose.ClientSession | null = null,
) {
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

  const name = input.header.name?.trim() || makeDraftJournalName();
  const adjustment = journalAdjustment(input);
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
    // A reason without the switch means nothing, so it is not stored.
    isAdjustment: adjustment.isAdjustment || undefined,
    adjustmentReason: adjustment.reason || undefined,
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
  header?: { date?: Date | string; ref?: string };
  lineIds?: any[];
  voucherType?: string;
  isAdjustment?: boolean;
  adjustmentReason?: string | null;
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
      header: {
        date: input.header?.date ? new Date(input.header.date) : new Date(),
        ...(input.header?.ref ? { ref: String(input.header.ref) } : {}),
      },
      lineIds: sanitizeLineIds(input.lineIds ?? []).map(normalizeLine),
      voucherType: input.voucherType,
      isAdjustment: input.isAdjustment,
      adjustmentReason: input.adjustmentReason,
      createdBy: existing?.createdBy ?? input.createdBy,
      ruleFlags: existing?.ruleFlags,
    },
    input.origin,
  );
  if (existing) draft.existingStatus = existing.status;
  const facts = await loadGuardFacts(draft, { tenantId: input.tenantId });
  // JRN-01: a person picks from the vendor list, so a record that is only a customer is not a vendor here.
  const both = [...facts.parties].filter(([, types]) => types.has("customer") && types.has("vendor")).map(([id]) => id);
  for (const id of await customersNotVendors(input.tenantId, both)) facts.parties.get(id)?.delete("vendor");
  const result = evaluateJournal(draft, facts);
  if (draft.isAdjustment && !draft.reason && !result.violations.some((v) => v.code === "ADJUSTMENT_REQUIRED")) {
    result.violations.push({ rule: "H-05", code: "ADJUSTMENT_REQUIRED", line: null, message: "An adjustment needs a reason.", fix: "Write why the entry is needed." });
    result.status = "rejected";
  }
  const renumber = (v: RuleViolation) => ({ ...v, line: v.line ? keptIndexes[v.line - 1] + 1 : null });
  const mode = await resolveTenantGuardMode(input.tenantId);
  return {
    status: result.status,
    violations: result.violations.map(renumber),
    flags: result.flags.map(renumber),
    mode,
    blocking: mode === "enforce" && result.status === "rejected",
    heldForReview: mode === "enforce" && result.status === "needs_review",
  };
}

/** SEC-01: every posting and reversal writes one hash-chained doc_audits row in the posting transaction. */
async function auditPosted(entry: Record<string, any>, session: mongoose.ClientSession | null) {
  const lines: any[] = Array.isArray(entry.lineIds) ? entry.lineIds : [];
  const sum = (k: "debit" | "credit") => lines.reduce((s, l) => s + Math.round((Number(l?.[k]) || 0) * 100), 0);
  const by = entry.actors?.postedBy?.id ? entry.actors.postedBy : entry.createdBy ? { kind: "user", id: String(entry.createdBy) } : null;
  await appendAudit({
    tenantId: String(entry.tenantId),
    objectType: "journal_entry",
    objectId: entry._id,
    action: entry.reversedEntryId ? "reverse" : "post",
    toState: DOCUMENT_STATUS.POSTED,
    docNumber: entry.header?.name,
    actor: by,
    after: {
      date: entry.header?.date, origin: entry.origin, debitMinor: sum("debit"), creditMinor: sum("credit"), lineCount: lines.length,
      ...(entry.reversedEntryId ? { reversedEntryId: entry.reversedEntryId } : {}),
    },
    session,
  });
}

async function withPostingTx<T>(
  tx: PostingTx | null,
  needsTx: boolean,
  fn: (activeTx: PostingTx | null) => Promise<T>,
): Promise<T> {
  if (tx) return fn(tx);
  if (needsTx) await ensureLedgerStoreReady();
  if (needsTx && supportsTransactions()) return runFinancialTransaction(fn);
  return fn(null);
}

export async function createJournalEntry(
  input: JournalPostingInput,
  tx: PostingTx | null = null,
  options: CreateJournalOptions = {},
) {
  const basePayload: Record<string, any> = await buildJournalEntryPayload(input, tx?.session ?? null);
  const origin = journalOrigin(input);
  const hasExplicitName = Boolean(explicitJournalName(input.header.name));
  const initiallyPosted = basePayload.status === DOCUMENT_STATUS.POSTED;

  return withPostingTx(tx, initiallyPosted, async (activeTx) => {
    const session = activeTx?.session ?? null;
    const payload: Record<string, any> = {
      ...basePayload,
      header: { ...basePayload.header },
    };

    // F18: fill missing line dimensions via active tenant DimensionRules when configured (mock-safe).
    if (mongoose.models?.DimensionRule && Array.isArray(payload.lineIds) && payload.lineIds.length > 0) {
      const hasRules = await mongoose.models.DimensionRule.exists({ tenantId: input.tenantId, active: true })
        .session(session)
        .catch(() => null);
      if (hasRules) {
        const resolved = await resolveDocumentDimensions({
          tenantId: input.tenantId,
          eventType: `journal.${origin}`,
          doc: { origin, voucherType: input.voucherType, header: payload.header },
        }).catch(() => null);
        const mappedDefaults = normalizeLineDimensions(resolved?.dims);
        if (mappedDefaults) {
          payload.lineIds = payload.lineIds.map((l: any) => ({
            ...l,
            dimensions: { ...mappedDefaults, ...(l.dimensions ?? {}) },
          }));
        }
      }
    }

    // ACC-05: every journal goes through the posting guard, inside the active transaction.
    const willActuallyPost = basePayload.status === DOCUMENT_STATUS.POSTED;
    const agentInitiated = Boolean(
      willActuallyPost &&
      (options.isAgent || input.actors?.requestedBy?.kind === "agent" || input.actors?.postedBy?.kind === "agent"),
    );
    const result = await guardJournal(toGuardDraft(payload, origin), {
      tenantId: input.tenantId,
      session,
      mode: options.guardMode,
      isAgent: agentInitiated,
    });
    const posting = requiresBalancedJournal(payload);
    if (result.blocking && !options.skipPostingRuleBlock && (posting || options.strictDraft)) throw new PostingRuleError(result);
    Object.assign(payload, { origin }, guardRecord(result));
    if (result.mode === "enforce" && result.status === "needs_review" && posting && options.reviewSoftFlags) {
      // §66.3: a manual or agent journal with a soft flag waits as a draft until a second user clears it.
      Object.assign(payload, { status: DOCUMENT_STATUS.DRAFT, voucherStatus: VOUCHER_STATUS.DRAFT, validatedAt: undefined, ledgerUpdatedAt: undefined });
    }

    const willPost = payload.status === DOCUMENT_STATUS.POSTED;
    if (willPost) {
      await assertFiscalYearsOpen(input.tenantId, [payload.header.date], session, origin); // ACC-15 AT-29
      assertAdjustmentApproved(payload);
      if (!hasExplicitName) {
        payload.header.name = await nextJournalEntryName({
          tenantId: input.tenantId,
          voucherType: input.voucherType,
          journalType: input.header.journalType,
          date: payload.header.date,
          session,
        });
      }
      payload.ledgerUpdatedAt = payload.ledgerUpdatedAt || new Date();
    }

    const entry = session
      ? (await JournalEntry.create([payload], { session }))[0]
      : await JournalEntry.create(payload);

    if (willPost) {
      await syncLedgerStoreOnPost(entry, { session });
      await auditPosted(entry, session);
    }

    if (payload.voucherStatus === VOUCHER_STATUS.POSTED && options.emitEvent !== false) {
      // Additive (docs/ai/BRIEF-02-BATCH-A.md B.2) — see lib/aiRuntime/runtime/safeEmit.ts
      // for why this can never throw or break an existing caller of this function.
      const emit = () => safeEmitEvent(input.tenantId, "journal.posted", { journalEntryId: String(entry._id) });
      // C-21: inside a transaction, emit only after commit so an aborted attempt never announces a journal.
      if (activeTx) activeTx.afterCommit.push(emit);
      else await emit();
    }

    return entry;
  });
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
  options: { reviewSoftFlags?: boolean; session?: mongoose.ClientSession | null; tx?: PostingTx | null } = {},
) {
  const wantsPost = set.status === DOCUMENT_STATUS.POSTED || set.voucherStatus === VOUCHER_STATUS.POSTED;
  const externalSession = options.tx?.session ?? options.session ?? null;

  const runUpdate = async (session: mongoose.ClientSession | null) => {
    const patch: Record<string, any> = { ...set };
    const existing = await JournalEntry.findOne({ _id: id, tenantId }, null, { session });
    if (!existing) return null;
    const wasPosted = existing.status === DOCUMENT_STATUS.POSTED || existing.voucherStatus === VOUCHER_STATUS.POSTED;
    const mutableKeys = Object.keys(patch).filter((k) => k !== "chatter");
    if (wasPosted && mutableKeys.length > 0) {
      // ACC-15 AT-29: closed fiscal-year protection takes precedence over H-12 immutability.
      const newDate = patch.header?.date ?? patch["header.date"] ?? existing.header?.date;
      await assertFiscalYearsOpen(tenantId, [existing.header?.date, newDate], session, existing.origin);
      // LED-03 / H-12: posted journals are append-only; corrections must go through reverseJournal / reverseEntry.
      throw new PostingRuleError({
        violations: [{ rule: "H-12", line: null, message: "This journal is posted and cannot be changed.", fix: "Post a reversal, then a corrected journal." }],
      });
    }
    if (wasPosted && mutableKeys.length === 0) {
      return JournalEntry.findOneAndUpdate({ _id: id, tenantId }, { $set: { chatter: patch.chatter } }, { new: true, session });
    }
    if (existing.approvalRequired && isAdjustmentRef(existing.header?.ref)) {
      // COA-09: an adjustment awaiting approval keeps its tag and its approval requirement until it posts.
      delete patch.approvalRequired;
      if (patch.header?.ref !== undefined) patch.header = { ...patch.header, ref: existing.header.ref };
      if (patch["header.ref"] !== undefined) patch["header.ref"] = existing.header.ref;
      delete patch.isAdjustment;
      delete patch.adjustmentReason;
    }
    if (patch.isAdjustment !== undefined || patch.adjustmentReason !== undefined) {
      const isAdjustment = (patch.isAdjustment ?? existing.isAdjustment) === true;
      patch.isAdjustment = isAdjustment;
      patch.adjustmentReason = isAdjustment ? journalAdjustment({ isAdjustment, adjustmentReason: patch.adjustmentReason ?? existing.adjustmentReason }).reason : null;
    }
    // F21: editing lines/header after another user approved invalidates that prior approval.
    if (
      existing.approvalDetails?.approvedAt &&
      (patch.lineIds !== undefined || patch.header !== undefined || patch["header.date"] !== undefined) &&
      !patch.approvalDetails?.approvedAt
    ) {
      patch.approvalDetails = {};
      patch.validatedAt = null;
      patch.validatedBy = null;
      if (patch.voucherStatus === undefined && existing.voucherStatus === VOUCHER_STATUS.APPROVED) {
        patch.voucherStatus = VOUCHER_STATUS.DRAFT;
      }
    }
    const next = {
      status: patch.status ?? existing.status,
      voucherStatus: patch.voucherStatus ?? existing.voucherStatus,
    };
    const changesPostedState = !wasPosted || patch.lineIds !== undefined || patch.header !== undefined;
    if (requiresBalancedJournal(next) && changesPostedState) {
      const merged = {
        header: { ...(existing.header as any)?.toObject?.() ?? existing.header, ...(patch.header ?? {}) },
        lineIds: patch.lineIds ?? existing.lineIds,
        voucherType: patch.voucherType ?? existing.voucherType,
        isAdjustment: patch.isAdjustment ?? existing.isAdjustment,
        adjustmentReason: patch.adjustmentReason ?? existing.adjustmentReason,
        createdBy: existing.createdBy,
        ruleFlags: existing.ruleFlags,
        payrollRunId: existing.payrollRunId,
      };
      const result = await guardJournal(
        { ...toGuardDraft(merged, journalOrigin({ origin: existing.origin, voucherType: merged.voucherType, header: merged.header })), existingStatus: wasPosted ? DOCUMENT_STATUS.POSTED : undefined },
        { tenantId, session },
      );
      if (result.blocking) throw new PostingRuleError(result);
      Object.assign(patch, guardRecord(result, existing.ruleFlags));
      if (result.mode === "enforce" && result.status === "needs_review" && options.reviewSoftFlags && next.status === DOCUMENT_STATUS.POSTED) {
        // Stays where it was until a second user clears the flags.
        delete patch.status;
        delete patch.voucherStatus;
        delete patch.ledgerUpdatedAt;
        delete patch.validatedAt;
        delete patch.validatedBy;
      }
    }

    const finalStatus = patch.status ?? existing.status;
    const transitioningToPosted = !wasPosted && finalStatus === DOCUMENT_STATUS.POSTED;
    // ACC-15 AT-29: neither the year a posted journal leaves nor the year it lands in may be closed.
    const newDate = patch.header?.date ?? patch["header.date"] ?? existing.header?.date;
    if (transitioningToPosted) {
      await assertFiscalYearsOpen(tenantId, [newDate], session, existing.origin);
      assertAdjustmentApproved({
        header: { ref: patch.header?.ref ?? patch["header.ref"] ?? existing.header?.ref },
        approvalRequired: existing.approvalRequired,
        approvalDetails: { approvedAt: patch.approvalDetails?.approvedAt ?? patch["approvalDetails.approvedAt"] ?? existing.approvalDetails?.approvedAt },
      });
    }
    else if (wasPosted && (patch.lineIds !== undefined || patch.header !== undefined || patch["header.date"] !== undefined || (patch.status && patch.status !== DOCUMENT_STATUS.POSTED))) {
      await assertFiscalYearsOpen(tenantId, [existing.header?.date, newDate], session, existing.origin);
    }
    if (transitioningToPosted) {
      const explicitName = explicitJournalName(patch.header?.name, patch["header.name"]);
      const existingName = String(existing.header?.name ?? "");
      if (!explicitName && (!existingName || existingName.startsWith("DRAFT/"))) {
        const entryDate = patch.header?.date ?? patch["header.date"] ?? existing.header?.date ?? new Date();
        const postedName = await nextJournalEntryName({
          tenantId,
          voucherType: patch.voucherType ?? existing.voucherType,
          journalType: patch.header?.journalType ?? existing.header?.journalType ?? "general",
          date: entryDate,
          session,
        });
        if (patch.header && typeof patch.header === "object") {
          patch.header = { ...patch.header, name: postedName };
        } else {
          patch["header.name"] = postedName;
        }
      }
      patch.ledgerUpdatedAt = patch.ledgerUpdatedAt ?? new Date();
    }

    const filter = transitioningToPosted
      ? { _id: id, tenantId, status: { $ne: DOCUMENT_STATUS.POSTED } }
      : { _id: id, tenantId };
    const updated = await JournalEntry.findOneAndUpdate(filter, { $set: patch }, { new: true, session });
    if (transitioningToPosted) {
      if (updated) {
        await syncLedgerStoreOnPost(updated, { session });
        await auditPosted(updated, session);
        return updated;
      }
      // Concurrent writer transitioned first; return current posted doc cleanly.
      return JournalEntry.findOne({ _id: id, tenantId }, null, { session });
    }
    return updated;
  };

  if (externalSession || !wantsPost || !supportsTransactions()) {
    return runUpdate(externalSession);
  }
  await ensureLedgerStoreReady();
  return runFinancialTransaction((tx) => runUpdate(tx?.session ?? null));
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

/** Payroll "posted to GL": posts draft journals cleanly; leaves already-posted journals untouched (immutable). */
export async function markJournalsPosted(tenantId: string, ids: unknown[], tx: PostingTx | null = null) {
  const session = tx?.session ?? null;
  for (const id of ids.filter(Boolean)) {
    const query = JournalEntry.findOne({ _id: id, tenantId }, "status voucherStatus", { session });
    const existing = query && typeof (query as any).lean === "function"
      ? await (query as any).lean()
      : await query;
    if (!existing) continue;
    if (existing.status === DOCUMENT_STATUS.POSTED && existing.voucherStatus === VOUCHER_STATUS.POSTED) continue;
    await updateJournalEntry(tenantId, id, {
      status: DOCUMENT_STATUS.POSTED,
      voucherStatus: VOUCHER_STATUS.POSTED,
      ledgerUpdatedAt: new Date(),
    }, { tx });
  }
}

/**
 * INT-04 / LED-03: posts the mirror of a posted journal and marks the original reversed (the same shape as opening
 * and year-end reversals). Returns null when it is already reversed. Pass `tx` so the reversal and the mark
 * commit together; the conditional mark makes a concurrent second reversal abort.
 */
export async function reverseJournal(
  tenantId: string,
  journalId: unknown,
  opts: {
    date: Date;
    ref: string;
    createdBy?: string;
    extra?: Pick<JournalPostingInput, "rawEventId" | "providerObjectId" | "ruleVersion">;
    chatterEntry?: { authorId?: mongoose.Types.ObjectId | string; body: string; createdAt?: Date };
    original?: Record<string, any> | null;
  },
  tx: PostingTx | null = null,
) {
  const session = tx?.session ?? null;
  let orig = opts.original ?? null;
  if (!orig || session) {
    const q = JournalEntry.findOne({ _id: journalId, tenantId, status: DOCUMENT_STATUS.POSTED });
    orig = q && typeof (q as any).session === "function"
      ? await (q as any).session(session).lean()
      : await q;
  }
  if (!orig || orig.status !== DOCUMENT_STATUS.POSTED) {
    throw new Error(`Journal ${String(journalId)} is not a posted journal of this workspace.`);
  }
  if (orig.isReversed) return null;
  const lineIds = (orig.lineIds || []).map((l: any) => {
    const obj = typeof l?.toObject === "function" ? l.toObject() : { ...l };
    delete obj._id;
    return {
      ...obj,
      accountId: obj.accountId,
      ...(obj.partnerId ? { partnerId: obj.partnerId } : {}),
      label: opts.chatterEntry ? `Reversal of [${orig!.header.name}]: ${obj.label || ""}` : `Reverse: ${obj.label ?? ""}`,
      debit: obj.credit || 0,
      credit: obj.debit || 0,
      ...(obj.amountCurrency ? { amountCurrency: -obj.amountCurrency } : {}),
    };
  });
  // The reversal of an adjustment is that adjustment undone, so it carries the same tag.
  const adjustment = journalAdjustment(orig);
  const reversal = await createPostedJournalEntry({
    tenantId,
    ...(adjustment.isAdjustment ? { isAdjustment: true, adjustmentReason: adjustment.reason } : {}),
    voucherType: orig.voucherType ?? "journal",
    origin: journalOrigin(orig),
    reversedEntryId: orig._id,
    header: { date: opts.date, journalType: orig.header.journalType, ref: opts.ref },
    lineIds,
    ...(orig.totals ? { totals: { amountUntaxed: orig.totals.amountUntaxed || 0, amountTax: orig.totals.amountTax || 0, amountTotal: orig.totals.amountTotal || 0 } } : {}),
    ...(opts.createdBy && mongoose.isValidObjectId(opts.createdBy) ? { createdBy: opts.createdBy } : {}),
    ...opts.extra,
  }, tx, { emitEvent: false });
  const updateOp: Record<string, any> = { $set: { isReversed: true, reversalEntryId: reversal._id } };
  if (opts.chatterEntry) {
    updateOp.$push = {
      chatter: {
        ...(opts.chatterEntry.authorId && mongoose.isValidObjectId(opts.chatterEntry.authorId)
          ? { authorId: new mongoose.Types.ObjectId(String(opts.chatterEntry.authorId)) }
          : {}),
        body: opts.chatterEntry.body,
        createdAt: opts.chatterEntry.createdAt ?? new Date(),
      },
    };
  }
  const marked = await JournalEntry.updateOne({ _id: orig._id, tenantId, isReversed: { $ne: true } }, updateOp, { session });
  if (marked && typeof marked.modifiedCount === "number" && marked.modifiedCount !== 1) {
    throw new Error(`Journal ${orig.header.name} was reversed concurrently.`);
  }
  // Imported here because grniClearing posts through this module.
  if (orig.voucherType === VOUCHER_TYPE.PURCHASE && journalOrigin(orig) === "purchase" && !orig.reversedEntryId) {
    const { reverseGrniClearsOfBill } = await import("@/lib/accounting/grniClearing");
    await reverseGrniClearsOfBill(tenantId, orig as any, { date: opts.date, ref: opts.ref, createdBy: opts.createdBy }, tx);
  }
  return reversal;
}

/**
 * LED-03: standalone non-tx fallback cleanup replaces hard-deleting posted journals. Posted journals are reversed
 * with a compensating entry; only unposted drafts are removed.
 */
export async function reversePostedJournals(
  tenantId: string,
  ids: unknown[],
  opts: { ref: string; createdBy?: string },
) {
  for (const id of ids.filter(Boolean)) {
    const existing = await JournalEntry.findOne({ _id: id, tenantId }, "status isReversed header.date").lean<any>();
    if (!existing) continue;
    if (existing.status === DOCUMENT_STATUS.POSTED) {
      if (!existing.isReversed) {
        await reverseJournal(tenantId, id, { date: existing.header?.date ?? new Date(), ref: opts.ref, createdBy: opts.createdBy });
      }
    } else {
      await JournalEntry.deleteOne({ _id: id, tenantId, status: { $ne: DOCUMENT_STATUS.POSTED } });
    }
  }
}

/** LED-03: delete a draft journal only (never posted/approved). Centralized inside lib/accounting/posting.ts. */
export async function deleteDraftJournalEntry(tenantId: string, id: unknown, checkedExisting?: { status?: string; voucherStatus?: string; isReversed?: boolean } | null, session: mongoose.ClientSession | null = null) {
  const existing = checkedExisting ?? await JournalEntry.findOne({ _id: id, tenantId }, null, { session });
  if (!existing) return null;
  if (
    existing.status === DOCUMENT_STATUS.POSTED ||
    existing.isReversed ||
    existing.voucherStatus === VOUCHER_STATUS.POSTED ||
    existing.voucherStatus === VOUCHER_STATUS.APPROVED
  ) {
    throw new Error("Cannot delete posted or approved entries");
  }
  return JournalEntry.findOneAndDelete({ _id: id, tenantId }, ...(session ? [{ session }] : []));
}

/**
 * MIG-10 full rollback (§65.6 form 1): deletes a migration's own opening journals and rebuilds the tenant's
 * `journal_lines`/`ledger_balances` in the same session, so INV-3 still holds. Only the migration rollback calls it,
 * after checking that no user posting exists since the commit; anything later is reversed with `reverseJournal`.
 */
export async function deleteMigrationJournals(tenantId: string, ids: unknown[], tx: PostingTx | null) {
  const session = tx?.session ?? null;
  const res = await JournalEntry.deleteMany({ tenantId, _id: { $in: ids }, origin: "opening_balance" }).session(session);
  await rebuildLedgerStore(tenantId, { session });
  return res.deletedCount;
}
