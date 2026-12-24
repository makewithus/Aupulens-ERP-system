/**
 * COA-09 (PRD §67.5 flow 2, owner decision D16.11–D16.12): "Adjust balance" on an account.
 *
 * The user gives the balance the account should have (`targetMinor`) or the change (`deltaMinor`), both debit-positive
 * paise, and a reason. `planAdjustment` drafts the journal without writing: the current balance on the day, the change,
 * deterministic counter-account suggestions (never a model call), the effect on the statements, and whether a person
 * must approve it. `createAdjustment` writes it as an ordinary manual journal tagged `Adjustment: <reason>`
 * (`ADJUSTMENT_REF_PREFIX` in posting.ts): posted at once when no approval rule applies, otherwise a draft with `approvalRequired`
 * that posts only after another user approves it (`assertAdjustmentApproved` in posting.ts).
 *
 * Rules: control accounts (receivables, payables, advances, employee payables) are adjusted per party, never in total;
 * inventory and fixed-asset classes are refused with a link to their own screens; a closed fiscal year is refused.
 * Approval: |change| above `AccountingSettings.journals.adjustBalanceApprovalMinor` (default 0 = always), a locked
 * period, an equity or tax account on either side, or a class whose manual lines need an approver.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AccountingSettings from "@/models/finance/AccountingSettings";
import ActivityLog from "@/models/admin/ActivityLog";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import { loadPlacements } from "@/lib/accounting/statements/placement";
import { getAccountClass, type AccountClassDef } from "@/lib/accounting/classes/registry";
import { findRoleAccount, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { ADJUSTMENT_REF_PREFIX, createJournalEntry } from "@/lib/accounting/posting";
import { assertFiscalYearsOpen, FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { businessDate } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS, VOUCHER_STATUS } from "@/lib/constants/statuses";
import type { Actor } from "@/lib/accounting/yearEndClose";

export class AdjustError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "AdjustError";
  }
  get body() {
    return { error: this.message, code: this.code, ...(this.details ?? {}) };
  }
}

export type AdjustInput = {
  targetMinor?: number;
  deltaMinor?: number;
  reason?: string;
  /** YYYY-MM-DD (IST business day); today when omitted. */
  date?: string;
  partyId?: string;
  counterAccountId?: string;
};

type ChartAccount = { id: string; code: string; name: string; classId: string | null; cls: AccountClassDef | undefined };
type Issue = { code: string; message: string; [k: string]: unknown };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PARTY_MODELS: Record<string, mongoose.Model<any>> = { customer: Customer, vendor: Vendor, employee: Employee };
const OWN_SERVICE: Record<string, { label: string; href: string }> = {
  INVENTORY: { label: "Stock adjustment", href: "/inventory/stock" },
  FIXED_ASSET: { label: "Fixed assets (revaluation or disposal)", href: "/finance/assets" },
};
const rupees = (minor: number) => minor / 100;
const toMinor = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const side = (net: number) => (net > 0 ? { debit: rupees(net), credit: 0 } : { debit: 0, credit: rupees(-net) });
const adjustAt = (day: string) => new Date(`${day}T12:00:00+05:30`);

async function chartAccount(tenantId: string, id: string, placements: Awaited<ReturnType<typeof loadPlacements>>): Promise<ChartAccount | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const a = await Account.findOne(
    { _id: id, tenantId, isActive: { $ne: false }, isPosting: { $ne: false }, status: { $nin: ["inactive", "archived"] } },
    "code accountCode name accountName",
  ).lean<Record<string, any>>();
  if (!a) return null;
  const classId = placements.get(String(a._id))?.classId ?? null;
  return { id: String(a._id), code: String(a.code ?? a.accountCode ?? ""), name: String(a.name ?? a.accountName ?? ""), classId, cls: classId ? getAccountClass(classId) : undefined };
}

/** First active posting account of a class, by code (for classes with no role, such as other income). */
async function firstOfClass(tenantId: string, classId: string, placements: Awaited<ReturnType<typeof loadPlacements>>) {
  const ids = [...placements].filter(([, p]) => p.classId === classId).map(([id]) => id);
  if (!ids.length) return null;
  const a = await Account.findOne({ _id: { $in: ids }, tenantId, isActive: { $ne: false }, isPosting: { $ne: false } }, "_id").sort({ code: 1, accountCode: 1 }).lean<{ _id: unknown }>();
  return a ? String(a._id) : null;
}

/**
 * Deterministic counter-account rules (§67.5 flow 2 examples): a cash shortage goes to other expenses, a cash excess
 * to other income; a bank difference to bank charges or other income, or Suspense until the reconciliation item is
 * found; income and expense accounts are reclassified against Suspense; anything else: a debit adjustment is
 * credited to other income, a credit adjustment debited to other expenses. Suspense is always the last resort.
 */
async function suggestCounters(tenantId: string, account: ChartAccount, deltaMinor: number, placements: Awaited<ReturnType<typeof loadPlacements>>) {
  const increase = deltaMinor > 0; // the adjusted account is debited
  const wanted: Array<{ role?: AccountRoleId; classId?: string; why: string }> = [];
  const element = account.cls?.element;
  if (account.classId === "cash") {
    wanted.push(increase ? { classId: "other_income", why: "Cash excess goes to other income." } : { role: "default_expense", why: "Cash shortage goes to other expenses." });
  } else if (account.cls?.controlRole === "BANK") {
    wanted.push(increase ? { classId: "other_income", why: "Bank credit not yet booked (interest, refund) goes to other income." } : { role: "bank_charges", why: "Bank debit not yet booked goes to bank charges." });
    wanted.push({ role: "suspense", why: "Or park it in Suspense until the reconciliation item it belongs to is found." });
  } else if (element === "INCOME" || element === "EXPENSE") {
    wanted.push({ role: "suspense", why: "Reclassify against Suspense, then post it to the account it belongs to." });
  } else {
    wanted.push(increase ? { classId: "other_income", why: "The increase is credited to other income." } : { role: "default_expense", why: "The decrease is charged to other expenses." });
  }
  wanted.push({ role: "suspense", why: "Suspense holds it until the right account is known; clear it before the year-end close." });

  const out: Array<{ accountId: string; code: string; name: string; reason: string }> = [];
  for (const w of wanted) {
    const id = w.role ? (await findRoleAccount(tenantId, w.role))?._id : await firstOfClass(tenantId, w.classId!, placements);
    if (!id || String(id) === account.id || out.some((o) => o.accountId === String(id))) continue;
    const acc = await chartAccount(tenantId, String(id), placements);
    if (acc) out.push({ accountId: acc.id, code: acc.code, name: acc.name, reason: w.why });
  }
  return out;
}

/** Debit-positive balance of one party on one account at the end of `day` (IST), from posted journals. */
async function partyBalanceMinor(tenantId: string, accountId: string, partyId: string, day: string) {
  const end = new Date(`${day}T23:59:59.999+05:30`);
  const acc = new mongoose.Types.ObjectId(accountId);
  const party = new mongoose.Types.ObjectId(partyId);
  const rows = await JournalEntry.aggregate<{ debit: number; credit: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "header.date": { $lte: end }, lineIds: { $elemMatch: { accountId: acc, partnerId: party } } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": acc, "lineIds.partnerId": party } },
    { $project: { debit: "$lineIds.debit", credit: "$lineIds.credit" } },
  ]);
  return rows.reduce((s, r) => s + toMinor(r.debit) - toMinor(r.credit), 0);
}

/** Drafts the adjustment: reads only. */
export async function planAdjustment(tenantId: string, accountId: string, input: AdjustInput, now = new Date()) {
  const placements = await loadPlacements(tenantId);
  const account = await chartAccount(tenantId, accountId, placements);
  if (!account) throw new AdjustError(404, "ACCOUNT_NOT_FOUND", "That account is not an active posting account of this workspace.");
  const own = account.cls ? OWN_SERVICE[account.cls.controlRole] : undefined;
  if (own) {
    throw new AdjustError(422, "USE_OWN_SERVICE", `${account.name} is adjusted through ${own.label}, so the stock or asset records move with it.`, { link: own });
  }

  const issues: Issue[] = [];
  const day = input?.date ? String(input.date) : businessDate(now);
  if (!DAY.test(day) || Number.isNaN(adjustAt(day).getTime())) throw new AdjustError(400, "INVALID_DATE", "Pick the adjustment date (YYYY-MM-DD).");
  const reason = String(input?.reason ?? "").trim();
  if (!reason) issues.push({ code: "REASON_REQUIRED", message: "Give a reason for the adjustment." });
  if (reason.length > 300) issues.push({ code: "REASON_TOO_LONG", message: "Keep the reason under 300 characters." });

  const hasTarget = input?.targetMinor !== undefined && input?.targetMinor !== null;
  const hasDelta = input?.deltaMinor !== undefined && input?.deltaMinor !== null;
  if (hasTarget === hasDelta) throw new AdjustError(400, "TARGET_OR_DELTA", "Give either the balance it should be or the amount to change, not both.");
  const amount = Number(hasTarget ? input.targetMinor : input.deltaMinor);
  if (!Number.isSafeInteger(amount)) throw new AdjustError(400, "INVALID_AMOUNT", "Amounts are whole paise.");

  // Control accounts: per party, never in total (§67.5 flow 2).
  const partyType = account.cls?.partyType ?? null;
  let party: { id: string; name: string } | null = null;
  if (partyType) {
    const pid = String(input?.partyId ?? "");
    if (!mongoose.isValidObjectId(pid)) throw new AdjustError(422, "PARTY_REQUIRED", `${account.name} is adjusted per ${partyType}, never in total. Pick the ${partyType}.`, { partyType });
    const doc = await PARTY_MODELS[partyType].findOne({ _id: pid, tenantId }, "header.name name firstName lastName").lean<Record<string, any>>();
    if (!doc) throw new AdjustError(422, "PARTY_NOT_FOUND", `That ${partyType} is not in this workspace.`);
    party = { id: pid, name: String(doc.header?.name ?? doc.name ?? [doc.firstName, doc.lastName].filter(Boolean).join(" ")) };
  } else if (input?.partyId) {
    issues.push({ code: "PARTIES_NOT_TRACKED", message: `${account.name} is not tracked by party; leave the party out.` });
  }

  const currentMinor = party
    ? await partyBalanceMinor(tenantId, account.id, party.id, day)
    : (await getAccountBalances(tenantId, { to: day, includeInactive: true })).accounts.find((r) => r.id === account.id)?.closingMinor ?? 0;
  const deltaMinor = hasTarget ? amount - currentMinor : amount;
  const targetMinor = currentMinor + deltaMinor;
  if (deltaMinor === 0) issues.push({ code: "NO_CHANGE", message: "The balance is already that amount." });

  const suggestions = deltaMinor === 0 ? [] : await suggestCounters(tenantId, account, deltaMinor, placements);
  let counter: ChartAccount | null = null;
  if (input?.counterAccountId) {
    counter = await chartAccount(tenantId, String(input.counterAccountId), placements);
    if (!counter) issues.push({ code: "COUNTER_NOT_FOUND", message: "The counter-account is not an active posting account of this workspace." });
    else if (counter.id === account.id) issues.push({ code: "COUNTER_SAME_ACCOUNT", message: "Pick a different counter-account." });
    else if (counter.cls?.partyType) issues.push({ code: "COUNTER_NEEDS_PARTY", message: `${counter.name} is tracked by party; adjust it from its own account page.` });
    else if (counter.cls && OWN_SERVICE[counter.cls.controlRole]) issues.push({ code: "COUNTER_USE_OWN_SERVICE", message: `${counter.name} moves only through ${OWN_SERVICE[counter.cls.controlRole].label}.` });
  } else if (suggestions[0]) {
    counter = await chartAccount(tenantId, suggestions[0].accountId, placements);
  } else if (deltaMinor !== 0) {
    issues.push({ code: "COUNTER_REQUIRED", message: "No counter-account could be suggested; pick one." });
  }

  // A closed fiscal year takes nothing (ACC-15 AT-29).
  try {
    await assertFiscalYearsOpen(tenantId, [adjustAt(day)]);
  } catch (e) {
    if (!(e instanceof FiscalYearClosedError)) throw e;
    issues.push({ code: "FISCAL_YEAR_CLOSED", message: e.message });
  }

  // Approval (§67.5 flow 2, D16.11).
  const settings = await AccountingSettings.findOne({ tenantId }, "journals.adjustBalanceApprovalMinor").lean<{ journals?: { adjustBalanceApprovalMinor?: number } }>();
  const thresholdMinor = Math.max(0, Number(settings?.journals?.adjustBalanceApprovalMinor ?? 0));
  const approvalReasons: string[] = [];
  if (Math.abs(deltaMinor) > thresholdMinor || thresholdMinor === 0) approvalReasons.push(thresholdMinor === 0 ? "Every adjustment is approved (no threshold set)." : `Above the approval threshold of ${rupees(thresholdMinor)}.`);
  const sides = [account, counter].filter((a): a is ChartAccount => Boolean(a));
  if (sides.some((a) => a.cls?.element === "EQUITY")) approvalReasons.push("It touches an equity account.");
  if (sides.some((a) => a.cls?.controlRole === "TAX")) approvalReasons.push("It touches a tax account.");
  if (sides.some((a) => a.cls?.manualNeedsApproval)) approvalReasons.push("Manual entries on this class need an approver.");
  try {
    await assertTransactionNotLocked(tenantId, "accountant", adjustAt(day));
  } catch (e) {
    if (!(e instanceof TransactionLockError)) throw e;
    approvalReasons.push("The period is locked: it posts after approval once the lock is lifted.");
  }

  // The journal and its effect on the statements.
  const lineIds: Array<Record<string, unknown>> = [];
  if (deltaMinor !== 0 && counter) {
    lineIds.push({ accountId: account.id, ...(party ? { partnerId: party.id } : {}), label: `Adjustment: ${reason}`, ...side(deltaMinor) });
    lineIds.push({ accountId: counter.id, label: `Adjustment of ${account.code} ${account.name}`, ...side(-deltaMinor) });
  }
  const effect = sides.map((a, i) => {
    const debitMinor = i === 0 ? deltaMinor : -deltaMinor;
    return { accountId: a.id, code: a.code, name: a.name, element: a.cls?.element ?? null, statementLine: a.cls?.statementLines.IN_DIV2 ?? null, debitMinor };
  });
  // Profit moves by credits less debits on income and expense lines.
  const profitMinor = -effect.filter((e) => e.element === "INCOME" || e.element === "EXPENSE").reduce((s, e) => s + e.debitMinor, 0);

  return {
    account: { id: account.id, code: account.code, name: account.name, classId: account.classId, element: account.cls?.element ?? null, normalBalance: account.cls?.normalBalance ?? null, partyType },
    party, date: day, reason, currentMinor, deltaMinor, targetMinor,
    suggestions, counter: counter ? { accountId: counter.id, code: counter.code, name: counter.name } : null,
    effect, profitMinor,
    approval: { required: approvalReasons.length > 0, reasons: approvalReasons, thresholdMinor },
    issues, lineIds,
  };
}

/** Writes the adjustment: posted when no approval rule applies, otherwise a draft that waits for another user's approval. */
export async function createAdjustment(tenantId: string, accountId: string, input: AdjustInput, actor: Actor, now = new Date()) {
  const plan = await planAdjustment(tenantId, accountId, input, now);
  if (plan.issues.length) throw new AdjustError(422, "ADJUST_NOT_READY", "The adjustment cannot be made yet.", { issues: plan.issues });
  const by = actor.userId && mongoose.isValidObjectId(actor.userId) ? actor.userId : undefined;
  const post = !plan.approval.required;
  const entry = await createJournalEntry({
    tenantId, voucherType: "journal", origin: "manual",
    header: { date: adjustAt(plan.date), journalType: "general", ref: `${ADJUSTMENT_REF_PREFIX}${plan.reason}` },
    isAdjustment: true, adjustmentReason: plan.reason,
    lineIds: plan.lineIds,
    approvalRequired: !post,
    status: post ? DOCUMENT_STATUS.POSTED : DOCUMENT_STATUS.DRAFT,
    voucherStatus: post ? VOUCHER_STATUS.POSTED : VOUCHER_STATUS.DRAFT,
    ...(by ? { createdBy: by } : {}),
  } as Parameters<typeof createJournalEntry>[0]);
  if (by) {
    await ActivityLog.create({
      tenantId, userId: by, userName: actor.userName || "unknown", userEmail: actor.userEmail || "unknown", userRole: actor.userRole || "unknown",
      activity: "balance_adjusted",
      details: `${post ? "Posted" : "Drafted for approval"} adjustment ${entry._id} on ${plan.account.code} ${plan.account.name}${plan.party ? ` (${plan.party.name})` : ""}: ${rupees(plan.deltaMinor)}; reason: ${plan.reason}`,
      timestamp: new Date(),
    }).catch(() => {});
  }
  return {
    journalId: String(entry._id), name: entry.header?.name, status: entry.status,
    approvalRequired: !post, approvalReasons: plan.approval.reasons,
    deltaMinor: plan.deltaMinor, targetMinor: plan.targetMinor, counter: plan.counter,
  };
}
