/**
 * ACC-15 (PRD §66, AT-28..30, §67 CT-12; owner decisions D16.1–D16.7): year-end close and reopen.
 *
 * Close posts one journal dated the fiscal year's last day (31 March, IST) with origin `year_end_close` and
 * `closingOfFY`, which zeroes every account whose class closes at year end (registry `yearEnd`):
 *   CLOSE_TO_RETAINED_EARNINGS → the `retained_earnings` role account, or the `capital` role account when the chart
 *     has no retained-earnings account (proprietorship / partnership, CT-12);
 *   CLOSE_TO_CAPITAL (drawings) → the `capital` role account;
 *   CLOSE_TO_OCI_RESERVE → the `oci_reserve` role account.
 * Years close oldest first: while an earlier year's profit is still unclosed (a closing account has an opening
 * balance at this year's start) the close is refused (gate EARLIER_YEAR_NOT_CLOSED), so each closing journal holds
 * only its own year and the balance sheet shows no "profit for the period" for a closed year.
 * No carry-forward journal: balances are cumulative. Then the year is marked closed and posting.ts refuses anything
 * dated in it (AT-29). Reopen (admin only, with a reason) marks the year reopened and posts the exact reversal of
 * the closing journal on the same date, so the audit trail keeps both (AT-30).
 *
 * The P&L and cash flow leave `year_end_close` lines out (statements engine), so the year's profit still shows;
 * the balance sheet, trial balance and INV-3 keep them.
 */
import mongoose from "mongoose";
import { appendAudit, userActor } from "@/lib/audit/chain";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import FiscalYearClose, { type IFiscalYearClose } from "@/models/finance/FiscalYearClose";
import ActivityLog from "@/models/admin/ActivityLog";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { loadPlacements } from "@/lib/accounting/statements/placement";
import { getAccountClass, type YearEnd } from "@/lib/accounting/classes/registry";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { AccountRoleError, findRoleAccount, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export class YearEndError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "YearEndError";
  }
  get body() {
    return { error: this.message, code: this.code, ...(this.details ?? {}) };
  }
}

export type Actor = { userId?: string; userName?: string; userEmail?: string; userRole?: string };

export function parseFiscalYear(fy: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(fy ?? "");
  if (!m || (Number(m[1]) + 1) % 100 !== Number(m[2])) throw new YearEndError(400, "INVALID_FISCAL_YEAR", "Fiscal year must look like 2025-26.");
  const start = Number(m[1]);
  return { fiscalYear: fy, from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

/** Noon IST on 31 March: inside the year whatever the server's zone. */
const closeDate = (to: string) => new Date(`${to}T06:30:00.000Z`);

export type Target = "retained_earnings" | "capital" | "oci_reserve";
export const TARGET_OF: Partial<Record<YearEnd, Target>> = {
  CLOSE_TO_RETAINED_EARNINGS: "retained_earnings",
  CLOSE_TO_CAPITAL: "capital",
  CLOSE_TO_OCI_RESERVE: "oci_reserve",
};

export type Gate = { gate: string; message: string; items?: unknown[] };
type CloseLine = { accountId: string; code: string; name: string; classId: string; closingMinor: number; target: Target };

export type ClosePlan = {
  fiscalYear: string;
  from: string;
  to: string;
  closeDate: Date;
  gates: Gate[];
  lines: CloseLine[];
  targets: Partial<Record<Target, { accountId: string; code: string; name: string; amountMinor: number }>>;
  profitMinor: number;
};

async function roleTarget(tenantId: string, role: AccountRoleId) {
  try {
    return await findRoleAccount(tenantId, role);
  } catch (error) {
    if (error instanceof AccountRoleError) return null;
    throw error;
  }
}

/** Where CLOSE_TO_RETAINED_EARNINGS goes: retained earnings, else (no RE account in the chart) the capital account. COA-08 reuses it. */
export async function resolveTargets(tenantId: string, needed: Set<Target>, gates: Gate[]) {
  const out = new Map<Target, { _id: unknown; code?: string; accountCode?: string; name?: string; accountName?: string }>();
  const capitalCandidates = async () =>
    Account.find({ tenantId, accountClass: "share_capital", isActive: { $ne: false }, status: { $nin: ["inactive", "archived"] } }, "code accountCode name accountName").lean();
  const capital = async () => {
    const found = await roleTarget(tenantId, "capital");
    if (found) return found;
    const list = await capitalCandidates();
    gates.push({
      gate: "CAPITAL_ROLE_REQUIRED",
      message: list.length > 1
        ? "This chart has more than one capital account. Choose the one profit and drawings close to (account role \"capital\")."
        : "No capital account found to close profit or drawings to. Add one, or set the \"capital\" account role.",
      items: list.map((a) => ({ accountId: String(a._id), code: a.code ?? a.accountCode, name: a.name ?? a.accountName })),
    });
    return null;
  };
  // CT-12: a proprietorship or partnership chart has a capital account and no retained-earnings account.
  const hasRe = Boolean(await Account.exists({ tenantId, accountClass: "retained_earnings", isActive: { $ne: false } }));
  const toCapital = needed.has("capital") || (needed.has("retained_earnings") && !hasRe);
  const cap = toCapital ? await capital() : null;
  if (cap) out.set("capital", cap);
  if (needed.has("retained_earnings")) {
    if (!hasRe) {
      if (cap) out.set("retained_earnings", cap);
    } else {
      const re = await roleTarget(tenantId, "retained_earnings");
      if (re) out.set("retained_earnings", re);
      else gates.push({ gate: "RETAINED_EARNINGS_ROLE_REQUIRED", message: "Set the \"retained_earnings\" account role: more than one account could take the profit." });
    }
  }
  if (needed.has("oci_reserve")) {
    const oci = await roleTarget(tenantId, "oci_reserve");
    if (oci) out.set("oci_reserve", oci);
    else gates.push({ gate: "OCI_RESERVE_REQUIRED", message: "OCI items need an OCI reserve account to close to (account role \"oci_reserve\")." });
  }
  return out;
}

/** What closing the year would post, and every gate that refuses it. Writes nothing. */
export async function planYearEndClose(tenantId: string, fy: string, now = new Date()): Promise<ClosePlan> {
  const { fiscalYear, from, to } = parseFiscalYear(fy);
  const gates: Gate[] = [];
  const today = dateInTimeZone(now, BUSINESS_TIMEZONE);
  if (today <= to) gates.push({ gate: "YEAR_NOT_ENDED", message: `Fiscal year ${fiscalYear} ends on ${to}; it can be closed from the next day.` });

  const active = await isLedgerV2Reports(tenantId);
  const [balances, placements] = await Promise.all([
    getAccountBalances(tenantId, { from, to, includeInactive: true, ledgerStoreActive: active }),
    loadPlacements(tenantId),
  ]);

  const lines: CloseLine[] = [];
  const earlier: unknown[] = [];
  const mustBeZero: unknown[] = [];
  const unmapped: unknown[] = [];
  for (const row of balances.accounts) {
    const p = placements.get(row.id);
    const cls = p?.classId ? getAccountClass(p.classId) : undefined;
    if (row.openingMinor !== 0 && cls && TARGET_OF[cls.yearEnd]) {
      earlier.push({ accountId: row.id, code: p?.code ?? "", name: p?.name ?? row.id, openingMinor: row.openingMinor });
    }
    if (row.closingMinor === 0) continue;
    const item = { accountId: row.id, code: p?.code ?? "", name: p?.name ?? row.id, closingMinor: row.closingMinor };
    if (!cls) {
      unmapped.push(item);
      continue;
    }
    if (cls.yearEnd === "MUST_BE_ZERO") mustBeZero.push({ ...item, classId: cls.id });
    const target = TARGET_OF[cls.yearEnd];
    if (target) lines.push({ ...item, classId: cls.id, target });
  }
  if (earlier.length) {
    gates.push({
      gate: "EARLIER_YEAR_NOT_CLOSED",
      message: `Profit or drawings of years before ${fiscalYear} are not closed. Close the earlier years first, oldest first.`,
      items: earlier,
    });
  }
  if (mustBeZero.length) {
    gates.push({ gate: "MUST_BE_ZERO", message: "Suspense and the opening-balance difference must be cleared before the year is closed.", items: mustBeZero });
  }
  if (unmapped.length) {
    gates.push({ gate: "UNMAPPED_ACCOUNTS", message: "These accounts have a balance but no class, so the close cannot tell whether they close.", items: unmapped });
  }

  const inv = await checkLedgerInvariants(tenantId);
  if (!inv.inv1.ok) {
    gates.push({ gate: "TRIAL_BALANCE", message: "The trial balance does not balance (INV-1).", items: inv.inv1.unbalancedEntries });
  }
  const bounds = { $gte: new Date(`${from}T00:00:00+05:30`), $lte: new Date(`${to}T23:59:59.999+05:30`) };
  const drafts = await JournalEntry.find(
    { tenantId, "header.date": bounds, status: { $nin: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] } },
    "header.name header.date status",
  ).sort({ "header.date": 1 }).limit(200).lean<Array<{ _id: unknown; header?: { name?: string; date?: Date }; status?: string }>>();
  if (drafts.length) {
    gates.push({
      gate: "DRAFT_JOURNALS",
      message: "Post or delete the journals still in draft in this year.",
      items: drafts.map((d) => ({ journalId: String(d._id), name: d.header?.name, date: d.header?.date ? dateInTimeZone(d.header.date, BUSINESS_TIMEZONE) : null, status: d.status })),
    });
  }

  const resolved = await resolveTargets(tenantId, new Set(lines.map((l) => l.target)), gates);
  const targets: ClosePlan["targets"] = {};
  for (const l of lines) {
    const acc = resolved.get(l.target);
    if (!acc) continue;
    const t = (targets[l.target] ??= { accountId: String(acc._id), code: acc.code ?? acc.accountCode ?? "", name: acc.name ?? acc.accountName ?? "", amountMinor: 0 });
    t.amountMinor += l.closingMinor; // debit-positive: the target takes the closed accounts' net
  }
  const profitMinor = -lines.filter((l) => getAccountClass(l.classId)?.element === "INCOME" || getAccountClass(l.classId)?.element === "EXPENSE")
    .reduce((s, l) => s + l.closingMinor, 0);
  return { fiscalYear, from, to, closeDate: closeDate(to), gates, lines, targets, profitMinor };
}

const rupees = (minor: number) => minor / 100;
const side = (debitPositiveMinor: number) =>
  debitPositiveMinor > 0 ? { debit: rupees(debitPositiveMinor), credit: 0 } : { debit: 0, credit: rupees(-debitPositiveMinor) };

async function audit(tenantId: string, actor: Actor, activity: string, details: string) {
  if (!actor.userId || !mongoose.isValidObjectId(actor.userId)) return;
  await ActivityLog.create({
    tenantId,
    userId: actor.userId,
    userName: actor.userName || "unknown",
    userEmail: actor.userEmail || "unknown",
    userRole: actor.userRole || "unknown",
    activity,
    details,
    timestamp: new Date(),
  });
}

export async function yearEndStatus(tenantId: string, fy?: string) {
  if (fy) parseFiscalYear(fy);
  const rows = await FiscalYearClose.find({ tenantId, ...(fy ? { fiscalYear: fy } : {}) }).sort({ fiscalYear: -1 }).lean<IFiscalYearClose[]>();
  return rows.map((r) => ({
    fiscalYear: r.fiscalYear,
    status: r.status,
    closingJournalId: r.closingJournalId ? String(r.closingJournalId) : null,
    closedAt: r.closedAt,
    closedBy: r.closedBy ? String(r.closedBy) : null,
    reopenedAt: r.reopenedAt ?? null,
    reopenedBy: r.reopenedBy ? String(r.reopenedBy) : null,
    reopenReason: r.reopenReason ?? null,
    reversalJournalId: r.reversalJournalId ? String(r.reversalJournalId) : null,
    history: r.history ?? [],
  }));
}

/** AT-28: close the year (all gates must pass). */
/** `outerTx`: run inside the caller's transaction (the two-person close lock), so the close and the lock commit together. */
export async function closeFiscalYear(tenantId: string, fy: string, actor: Actor, now = new Date(), outerTx: PostingTx | null = null) {
  const { fiscalYear } = parseFiscalYear(fy);
  const existing = await FiscalYearClose.findOne({ tenantId, fiscalYear }).lean<IFiscalYearClose>();
  if (existing?.status === "closed") throw new YearEndError(409, "ALREADY_CLOSED", `Fiscal year ${fiscalYear} is already closed.`);
  const laterClosed = await FiscalYearClose.findOne({ tenantId, status: "closed", fiscalYear: { $gt: fiscalYear } }, "fiscalYear").lean<{ fiscalYear: string }>();
  if (laterClosed) {
    throw new YearEndError(409, "LATER_YEAR_CLOSED", `Fiscal year ${laterClosed.fiscalYear} is closed. Reopen it before closing an earlier year.`);
  }
  const plannedAt = new Date();
  const plan = await planYearEndClose(tenantId, fiscalYear, now);
  if (plan.gates.length) throw new YearEndError(422, "CLOSE_GATES_FAILED", `Fiscal year ${fiscalYear} cannot be closed yet.`, { gates: plan.gates });

  const body = async (tx: PostingTx | null) => {
    const session = tx?.session ?? null;
    // shortcut: postings committed between the plan and this transaction are caught here; a posting racing this very
    // transaction is not (it read the year as open). Serialise through a per-tenant lock document if that matters.
    const changed = await JournalEntry.exists({
      tenantId, status: DOCUMENT_STATUS.POSTED, "header.date": { $lte: plan.closeDate }, updatedAt: { $gte: plannedAt }, origin: { $ne: "year_end_close" },
    }).session(session);
    if (changed) throw new YearEndError(409, "LEDGER_CHANGED", "The ledger changed while the close was being prepared. Try again.");

    let journalId: mongoose.Types.ObjectId | null = null;
    if (plan.lines.length) {
      const lineIds = [
        ...plan.lines.map((l) => ({ accountId: l.accountId, label: `Close ${l.name} for FY ${fiscalYear}`, ...side(-l.closingMinor) })),
        ...Object.values(plan.targets).filter((t) => t && t.amountMinor !== 0).map((t) => ({
          accountId: t!.accountId, label: `Year-end close FY ${fiscalYear}`, ...side(t!.amountMinor),
        })),
      ];
      const entry = await createPostedJournalEntry({
        tenantId,
        header: { date: plan.closeDate, journalType: "general", ref: `Year-end close FY ${fiscalYear}` },
        lineIds,
        voucherType: "journal",
        origin: "year_end_close",
        closingOfFY: fiscalYear,
        ...(actor.userId && mongoose.isValidObjectId(actor.userId) ? { createdBy: actor.userId } : {}),
      }, tx, { emitEvent: false });
      journalId = entry._id as mongoose.Types.ObjectId;
    }
    const at = new Date();
    const by = actor.userId && mongoose.isValidObjectId(actor.userId) ? new mongoose.Types.ObjectId(actor.userId) : undefined;
    const set = {
      status: "closed" as const, closingJournalId: journalId ?? undefined, closedAt: at, closedBy: by,
      reopenedAt: undefined, reopenedBy: undefined, reopenReason: undefined, reversalJournalId: undefined,
    };
    // Only an open (never closed, or reopened) year turns closed: a concurrent close loses here.
    const record = await FiscalYearClose.findOneAndUpdate(
      { tenantId, fiscalYear, status: { $ne: "closed" } },
      { $set: set, $push: { history: { action: "closed", journalId: journalId ?? undefined, by, at } } },
      { upsert: true, new: true, session },
    ).catch((error) => {
      if ((error as { code?: number }).code === 11000) throw new YearEndError(409, "ALREADY_CLOSED", `Fiscal year ${fiscalYear} is already closed.`);
      throw error;
    });
    // SEC-01: period change on the hash chain, in the close transaction.
    await appendAudit({ tenantId, objectType: "fiscal_year", objectId: record!._id, action: "close", fromState: "open", toState: "closed", docNumber: fiscalYear, actor: userActor({ id: actor.userId, name: actor.userName }), after: { closingJournalId: journalId ?? null }, session });
    return { record, journalId };
  };
  const result = outerTx ? await body(outerTx) : await runFinancialTransaction(body);

  const logClose = async () => {
    await audit(tenantId, actor, "fiscal_year_closed", `FY ${fiscalYear} closed${result.journalId ? `; closing journal ${result.journalId}` : " (nothing to close)"}`).catch(() => {});
  };
  if (outerTx) outerTx.afterCommit.push(logClose);
  else await logClose();
  return {
    fiscalYear,
    status: "closed" as const,
    closingJournalId: result.journalId ? String(result.journalId) : null,
    profitMinor: plan.profitMinor,
    lines: plan.lines,
    targets: plan.targets,
  };
}

/** AT-30: reopen a closed year (admin only, reason required): the closing journal is reversed, both stay on record. */
export async function reopenFiscalYear(tenantId: string, fy: string, actor: Actor, reason: string) {
  const { fiscalYear } = parseFiscalYear(fy);
  if (!["admin", "master-admin"].includes(actor.userRole ?? "")) {
    throw new YearEndError(403, "ADMIN_ONLY", "Only an administrator can reopen a closed year.");
  }
  const why = String(reason ?? "").trim();
  if (why.length < 3) throw new YearEndError(400, "REASON_REQUIRED", "Give a reason for reopening the year.");
  const laterClosed = await FiscalYearClose.findOne({ tenantId, status: "closed", fiscalYear: { $gt: fiscalYear } }, "fiscalYear").lean<{ fiscalYear: string }>();
  if (laterClosed) throw new YearEndError(409, "LATER_YEAR_CLOSED", `Fiscal year ${laterClosed.fiscalYear} is closed too. Reopen it first.`);

  const by = actor.userId && mongoose.isValidObjectId(actor.userId) ? new mongoose.Types.ObjectId(actor.userId) : undefined;
  const result = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const at = new Date();
    // Reopen first, so the reversal below may post into the year.
    const record = await FiscalYearClose.findOneAndUpdate(
      { tenantId, fiscalYear, status: "closed" },
      { $set: { status: "reopened", reopenedAt: at, reopenedBy: by, reopenReason: why } },
      { new: true, session },
    );
    if (!record) throw new YearEndError(409, "NOT_CLOSED", `Fiscal year ${fiscalYear} is not closed.`);

    let reversalId: mongoose.Types.ObjectId | null = null;
    if (record.closingJournalId) {
      const closing = await JournalEntry.findOne({ _id: record.closingJournalId, tenantId }, null, { session });
      if (!closing) throw new YearEndError(409, "CLOSING_JOURNAL_MISSING", "The closing journal of this year is missing.");
      const reversal = await createPostedJournalEntry({
        tenantId,
        header: { date: closing.header.date, journalType: "general", ref: `Reopen FY ${fiscalYear}: ${why}`.slice(0, 200) },
        lineIds: closing.lineIds.map((l: any) => ({ accountId: l.accountId, label: `Reverse: ${l.label ?? ""}`, debit: l.credit, credit: l.debit })),
        voucherType: "journal",
        origin: "year_end_close",
        reversedEntryId: closing._id as mongoose.Types.ObjectId,
        ...(by ? { createdBy: by } : {}),
      }, tx, { emitEvent: false });
      reversalId = reversal._id as mongoose.Types.ObjectId;
      await JournalEntry.updateOne(
        { _id: closing._id, tenantId },
        { $set: { isReversed: true, reversalEntryId: reversalId } },
        { session },
      );
    }
    await FiscalYearClose.updateOne(
      { _id: record._id, tenantId },
      { $set: { reversalJournalId: reversalId ?? undefined }, $push: { history: { action: "reopened", journalId: reversalId ?? undefined, by, at, reason: why } } },
      { session },
    );
    await appendAudit({ tenantId, objectType: "fiscal_year", objectId: record._id, action: "reopen", fromState: "closed", toState: "reopened", docNumber: fiscalYear, actor: userActor({ id: actor.userId, name: actor.userName }), reason: why, after: { reversalJournalId: reversalId }, session });
    return { reversalId };
  });

  await audit(tenantId, actor, "fiscal_year_reopened", `FY ${fiscalYear} reopened: ${why}${result.reversalId ? `; reversal journal ${result.reversalId}` : ""}`).catch(() => {});
  return { fiscalYear, status: "reopened" as const, reversalJournalId: result.reversalId ? String(result.reversalId) : null };
}
