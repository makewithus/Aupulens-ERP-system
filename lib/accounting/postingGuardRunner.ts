/**
 * DB side of the posting guard (ticket ACC-05): loads what guardJournal() needs inside the posting
 * transaction, runs it, and applies the rollout mode.
 *
 * POSTING_GUARD_MODE (ACC-09 rollout):
 *   observe (default) - log every violation and flag as "[posting-guard]" JSON, never block.
 *   enforce           - hard violations throw PostingRuleError (HTTP 422, 66.3 error contract).
 *   off               - skip entirely (emergency switch).
 * Flip to enforce only after ACC-07 has classified every account and the observe log is clean.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import { DOCUMENT_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { inferLegacyAccountClass, isAccountClassId, type JournalOrigin } from "@/lib/accounting/classes/registry";
import {
  guardJournal,
  postingRuleErrorBody,
  toMinor,
  type GuardAccount,
  type GuardContext,
  type GuardDraft,
  type GuardResult,
} from "@/lib/accounting/postingGuard";

export type PostingGuardMode = "off" | "observe" | "enforce";

export function postingGuardMode(): PostingGuardMode {
  const m = process.env.POSTING_GUARD_MODE;
  return m === "off" || m === "enforce" ? m : "observe";
}

export class PostingRuleError extends Error {
  status = 422;
  constructor(public result: GuardResult) {
    super(result.violations.map((v) => v.message).join(" "));
    this.name = "PostingRuleError";
  }
  get body() {
    return postingRuleErrorBody(this.result);
  }
}

/** Fallback for journals written before `origin` was stored. */
export function inferOrigin(entry: { voucherType?: string | null; header?: { journalType?: string | null } | null }): JournalOrigin {
  if (entry.voucherType === "sales" || entry.header?.journalType === "sale") return "sales";
  if (entry.voucherType === "purchase" || entry.header?.journalType === "purchase") return "purchase";
  return "manual";
}

const LOCK_MODULE: Partial<Record<JournalOrigin, string>> = {
  sales: TRANSACTION_LOCK_MODULE.SALES,
  purchase: TRANSACTION_LOCK_MODULE.PURCHASES,
  banking: TRANSACTION_LOCK_MODULE.BANKING,
};

type Session = mongoose.ClientSession | null | undefined;

export async function loadGuardContext(
  tenantId: string,
  draft: GuardDraft,
  { session, existingStatus }: { session?: Session; existingStatus?: string | null } = {},
): Promise<GuardContext> {
  const ids = [...new Set(draft.lines.map((l) => String(l.accountId)).filter((id) => mongoose.isValidObjectId(id)))];
  const accounts: any[] = ids.length ? await Account.find({ _id: { $in: ids }, tenantId }).session(session ?? null).lean() : [];

  const typeIds = accounts.map((a) => a.accountType).filter(Boolean);
  const segments = new Map<string, string>(
    typeIds.length
      ? (await AccountType.find({ _id: { $in: typeIds }, tenantId }).session(session ?? null).lean()).map((t: any) => [String(t._id), t.segment])
      : [],
  );

  // Signed balance (debit positive) per account from posted journals, before this journal.
  const balances = new Map<string, number>();
  if (ids.length) {
    const rows = await JournalEntry.aggregate([
      { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } } },
      { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } } },
      { $group: { _id: "$lineIds.accountId", dr: { $sum: "$lineIds.debit" }, cr: { $sum: "$lineIds.credit" } } },
    ]).session(session ?? null);
    for (const r of rows) balances.set(String(r._id), toMinor(r.dr) - toMinor(r.cr));
  }

  const map = new Map<string, GuardAccount>();
  for (const a of accounts) {
    const id = String(a._id);
    const name = a.accountName || a.name || a.accountCode || a.code || id;
    const stored = isAccountClassId(a.accountClass) ? a.accountClass : null;
    map.set(id, {
      id,
      name,
      accountClass: stored ?? inferLegacyAccountClass({ account_type: a.account_type, segment: a.accountType ? segments.get(String(a.accountType)) : null, name }),
      isGroup: a.isGroup === true,
      active: a.isActive !== false && (a.status ?? "active") === "active",
      balanceMinor: balances.get(id) ?? 0,
      overdraftLimitMinor: typeof a.overdraftLimit === "number" ? toMinor(a.overdraftLimit) : 0,
      roles: a.roles, // account roles arrive with ACC-08

    });
  }

  const modules = [TRANSACTION_LOCK_MODULE.ALL, LOCK_MODULE[draft.origin] ?? TRANSACTION_LOCK_MODULE.ACCOUNTANT];
  const locks: any[] = await TransactionLock.find({ tenantId, isLocked: true, module: { $in: modules }, lockedUpToDate: { $ne: null } })
    .session(session ?? null)
    .lean();
  const lockedThrough = locks.reduce<Date | null>((max, l) => (!max || l.lockedUpToDate > max ? l.lockedUpToDate : max), null);

  return { accounts: map, lockedThrough, existingStatus };
}

/** Maps stored journal lines (partnerId, debit/credit in rupees) to guard lines. */
export function toGuardLines(lines: any[]): GuardDraft["lines"] {
  return (lines ?? []).map((l) => ({
    accountId: String(l.accountId ?? ""),
    debit: l.debit,
    credit: l.credit,
    partyId: l.partyId ?? (l.partnerId ? String(l.partnerId) : null),
    partyType: l.partyType ?? null,
    dimensions: l.dimensions,
    isAdjustment: l.isAdjustment,
    adjustmentReason: l.adjustmentReason,
    reference: l.reference,
  }));
}

/**
 * Log line for a guard result. Rule messages carry account names and amounts, so only ids and rule codes are
 * logged (CLAUDE.md logging rule: no PII, account or party names); the message is rebuilt from the journal id.
 */
export function guardLogLine(mode: PostingGuardMode, tenantId: string, origin: string, result: GuardResult, journal?: string) {
  const strip = (r: GuardResult["violations"]) => r.map(({ rule, code, line, accountId, acknowledged }) => ({ rule, code, line, accountId, acknowledged: Boolean(acknowledged) }));
  return JSON.stringify({ mode, tenantId, journal, origin, violations: strip(result.violations), flags: strip(result.flags) });
}

/**
 * Runs the guard for a journal about to be posted. Returns the result (null when mode is off) so the
 * caller can store soft flags on the entry; throws PostingRuleError on hard violations in enforce mode.
 */
export async function runPostingGuard(
  tenantId: string,
  draft: GuardDraft,
  opts: { session?: Session; existingStatus?: string | null; journalName?: string } = {},
): Promise<GuardResult | null> {
  const mode = postingGuardMode();
  if (mode === "off") return null;
  // Observe mode must never break or slow a posting: no live connection (unit tests) or a loader error just skips.
  if (mode === "observe" && mongoose.connection.readyState !== 1) return null;

  let result: GuardResult;
  try {
    result = guardJournal(draft, await loadGuardContext(tenantId, draft, opts));
  } catch (err) {
    if (mode === "enforce") throw err;
    console.warn("[posting-guard] skipped:", JSON.stringify({ tenantId, error: (err as Error)?.name }));
    return null;
  }

  if (!result.ok || result.flags.length) {
    // Structured line so the ACC-09 observe window can be reviewed from the platform logs.
    console.warn("[posting-guard]", guardLogLine(mode, tenantId, draft.origin, result, opts.journalName));
  }
  if (mode === "enforce" && !result.ok) throw new PostingRuleError(result);
  return result;
}

/** Journals of any status that use the account, and its posted balance in minor units (debit positive). */
export async function accountActivity(tenantId: string, accountId: string): Promise<{ lineCount: number; balanceMinor: number }> {
  const id = new mongoose.Types.ObjectId(accountId);
  const [lineCount, rows] = await Promise.all([
    JournalEntry.countDocuments({ tenantId, "lineIds.accountId": id }),
    JournalEntry.aggregate([
      { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": id } },
      { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": id } },
      { $group: { _id: null, dr: { $sum: "$lineIds.debit" }, cr: { $sum: "$lineIds.credit" } } },
    ]),
  ]);
  return { lineCount, balanceMinor: rows[0] ? toMinor(rows[0].dr) - toMinor(rows[0].cr) : 0 };
}
