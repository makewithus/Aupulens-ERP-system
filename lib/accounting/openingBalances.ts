/**
 * COA-08a (PRD §67.5 flow 1, owner decision D16.8–D16.10): opening balances at go-live.
 *
 * - `evaluateOpening` checks a grid (one row per posting account, Dr/Cr in paise, party breakdown for party-tracked
 *   accounts) and reports the difference, group subtotals and every issue; it writes nothing (PUT draft).
 * - `draftFromUpload` maps an uploaded trial balance (`openingMatcher.ts`, deterministic) into such a grid.
 * - `postOpening` posts ONE journal of type "opening" (origin `opening_balance`) dated the go-live date through
 *   posting.ts and the guard. Rules: any unresolved difference goes to the opening-difference account (999920), which
 *   blocks the year-end close until cleared; party-tracked accounts (receivables, payables, …) need a breakdown by
 *   party that ties to the account to the paisa (CT-09: 422 with the gap); on a 1 April go-live, income and expense
 *   balances are shown as a proposed retained-earnings line and move only when the user confirms it (D16.10).
 *   Posting again reverses the previous opening journal and posts a new version, until the first year-end close
 *   (then 409 OPENING_LOCKED).
 *
 * shortcut: party lines carry the reference and due date in the journal line label; open-invoice documents,
 * inventory layers, asset records, bank reconciliation dates and GST/TDS heads come with COA-08b.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AccountingSettings from "@/models/finance/AccountingSettings";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import ActivityLog from "@/models/admin/ActivityLog";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Employee from "@/models/hr/Employee";
import { loadPlacements } from "@/lib/accounting/statements/placement";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { resolveTargets, TARGET_OF, type Actor, type Gate, type Target } from "@/lib/accounting/yearEndClose";
import { mapTrialBalance, type ChartAccount, type UploadRow } from "@/lib/accounting/openingMatcher";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export class OpeningError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "OpeningError";
  }
  get body() {
    return { error: this.message, code: this.code, ...(this.details ?? {}) };
  }
}

/** Debit-positive paise owed by / to one party (an open invoice or bill). */
export type PartyLine = { partyId: string; ref?: string; date?: string; dueDate?: string; amountMinor: number };
export type OpeningLineInput = { accountId: string; debitMinor: number; creditMinor: number; parties?: PartyLine[] };
export type OpeningInput = { goLiveDate: string; lines: OpeningLineInput[]; confirmNominalToRetained?: boolean };
export type Issue = { code: string; message: string; accountId?: string; [k: string]: unknown };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PARTY_MODELS: Record<string, mongoose.Model<any>> = { customer: Customer, vendor: Vendor, employee: Employee };
const isNominal = (element: string | null | undefined) => element === "INCOME" || element === "EXPENSE";
const rupees = (minor: number) => minor / 100;
const side = (net: number) => (net > 0 ? { debit: rupees(net), credit: 0 } : { debit: 0, credit: rupees(-net) });
const goLiveAt = (day: string) => new Date(`${day}T00:00:00+05:30`);

/** Active posting accounts with their class (stored or inferred, as the statements place them). */
export async function openingChart(tenantId: string): Promise<Array<ChartAccount & { partyType: string | null; yearEnd: string | null }>> {
  const [accounts, placements] = await Promise.all([
    Account.find({ tenantId, isActive: { $ne: false }, isPosting: { $ne: false }, status: { $nin: ["inactive", "archived"] } }, "code accountCode name accountName")
      .sort({ code: 1, accountCode: 1 }).lean<Array<Record<string, any>>>(),
    loadPlacements(tenantId),
  ]);
  return accounts.map((a) => {
    const p = placements.get(String(a._id));
    const cls = p?.classId ? getAccountClass(p.classId) : undefined;
    return {
      id: String(a._id), code: String(a.code ?? a.accountCode ?? ""), name: String(a.name ?? a.accountName ?? ""),
      classId: cls?.id ?? null, element: cls?.element ?? null, partyType: cls?.partyType ?? null, yearEnd: cls?.yearEnd ?? null,
    };
  });
}

/** The posted opening journal in force (the latest version not reversed), if any. */
async function currentOpening(tenantId: string, session: mongoose.ClientSession | null = null) {
  return JournalEntry.findOne(
    { tenantId, origin: "opening_balance", "header.journalType": "opening", status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true }, reversedEntryId: { $exists: false } },
    null,
    { session, sort: { createdAt: -1 } },
  );
}

export async function openingStatus(tenantId: string) {
  const [settings, current, versions, locked] = await Promise.all([
    AccountingSettings.findOne({ tenantId }, "openingBalances").lean<{ openingBalances?: { goLiveDate?: Date } }>(),
    currentOpening(tenantId),
    JournalEntry.countDocuments({ tenantId, origin: "opening_balance", "header.journalType": "opening", reversedEntryId: { $exists: false } }),
    FiscalYearClose.exists({ tenantId }),
  ]);
  const lines = new Map<string, OpeningLineInput>();
  for (const l of current?.lineIds ?? []) {
    const id = String(l.accountId);
    const net = Math.round((l.debit ?? 0) * 100) - Math.round((l.credit ?? 0) * 100);
    const row = lines.get(id) ?? { accountId: id, debitMinor: 0, creditMinor: 0 };
    const total = row.debitMinor - row.creditMinor + net;
    row.debitMinor = Math.max(total, 0);
    row.creditMinor = Math.max(-total, 0);
    if (l.partnerId) (row.parties ??= []).push({ partyId: String(l.partnerId), amountMinor: net, ...(l.label ? { ref: String(l.label) } : {}) });
    lines.set(id, row);
  }
  const goLive = settings?.openingBalances?.goLiveDate;
  return {
    goLiveDate: goLive ? dateInTimeZone(goLive, BUSINESS_TIMEZONE) : null,
    current: current ? { journalId: String(current._id), name: current.header?.name, version: versions, lines: [...lines.values()] } : null,
    locked: Boolean(locked),
  };
}

/** Checks a grid and builds the journal it would post. Writes nothing. */
export async function evaluateOpening(tenantId: string, input: OpeningInput) {
  const issues: Issue[] = [];
  const goLiveDate = String(input?.goLiveDate ?? "");
  if (!DAY.test(goLiveDate) || Number.isNaN(goLiveAt(goLiveDate).getTime())) {
    issues.push({ code: "INVALID_GO_LIVE_DATE", message: "Pick the go-live date (YYYY-MM-DD)." });
  }
  const chart = await openingChart(tenantId);
  const byId = new Map(chart.map((a) => [a.id, a]));
  const fyStart = goLiveDate.endsWith("-04-01");

  const seen = new Set<string>();
  const rows: Array<{ account: (typeof chart)[number]; netMinor: number; parties: PartyLine[] }> = [];
  for (const l of Array.isArray(input?.lines) ? input.lines : []) {
    const account = byId.get(String(l?.accountId));
    const debit = Number(l?.debitMinor ?? 0);
    const credit = Number(l?.creditMinor ?? 0);
    if (!account) {
      issues.push({ code: "UNKNOWN_ACCOUNT", accountId: String(l?.accountId), message: "That account is not an active posting account of this workspace." });
      continue;
    }
    if (![debit, credit].every((v) => Number.isSafeInteger(v) && v >= 0)) {
      issues.push({ code: "INVALID_AMOUNT", accountId: account.id, message: `${account.name}: amounts are whole paise, zero or more.` });
      continue;
    }
    if (seen.has(account.id)) {
      issues.push({ code: "DUPLICATE_ACCOUNT", accountId: account.id, message: `${account.name} is listed twice.` });
      continue;
    }
    seen.add(account.id);
    const netMinor = debit - credit;
    if (netMinor === 0 && !(l.parties ?? []).length) continue;
    if (account.yearEnd === "MUST_BE_ZERO") {
      issues.push({ code: "ACCOUNT_NOT_ALLOWED", accountId: account.id, message: `${account.name} takes no opening balance; a difference goes to the opening-difference account by itself.` });
      continue;
    }
    rows.push({ account, netMinor, parties: Array.isArray(l.parties) ? l.parties : [] });
  }

  // CT-09: party-tracked accounts are broken down by party, to the paisa.
  const partyGaps: Issue[] = [];
  for (const r of rows) {
    if (!r.account.partyType) continue;
    const bad = r.parties.find((p) => !mongoose.isValidObjectId(p?.partyId) || !Number.isSafeInteger(Number(p?.amountMinor)) || Number(p?.amountMinor) === 0);
    if (bad) {
      issues.push({ code: "INVALID_PARTY_LINE", accountId: r.account.id, message: `${r.account.name}: every party line needs a ${r.account.partyType} and a non-zero amount in paise.` });
      continue;
    }
    const partiesMinor = r.parties.reduce((s, p) => s + Number(p.amountMinor), 0);
    if (partiesMinor !== r.netMinor) {
      partyGaps.push({
        code: "PARTY_BREAKDOWN_MISMATCH", accountId: r.account.id, accountCode: r.account.code, accountName: r.account.name,
        accountMinor: r.netMinor, partiesMinor, gapMinor: r.netMinor - partiesMinor,
        message: `${r.account.name}: the ${r.account.partyType} breakdown totals ${rupees(partiesMinor)} but the balance is ${rupees(r.netMinor)} (gap ${rupees(r.netMinor - partiesMinor)}).`,
      });
    }
    const ids = [...new Set(r.parties.map((p) => String(p.partyId)))];
    if (ids.length) {
      const found = await PARTY_MODELS[r.account.partyType].countDocuments({ tenantId, _id: { $in: ids } });
      if (found !== ids.length) issues.push({ code: "PARTY_NOT_FOUND", accountId: r.account.id, message: `${r.account.name}: a ${r.account.partyType} on the breakdown is not in this workspace.` });
    }
  }
  issues.push(...partyGaps);
  for (const r of rows) {
    if (!r.account.partyType && r.parties.length) issues.push({ code: "PARTIES_NOT_TRACKED", accountId: r.account.id, message: `${r.account.name} is not tracked by party; remove the breakdown.` });
  }

  // D16.10: on a 1 April go-live, income and expense balances belong in retained earnings (proposed, confirmed by the user).
  const nominal = fyStart ? rows.filter((r) => isNominal(r.account.element)) : [];
  let nominalProposal: null | { amountMinor: number; targets: Array<{ target: Target; accountId: string; code: string; name: string; amountMinor: number }>; accountIds: string[]; confirmed: boolean } = null;
  if (nominal.length) {
    const gates: Gate[] = [];
    const needed = new Set(nominal.map((r) => TARGET_OF[(r.account.yearEnd ?? "") as keyof typeof TARGET_OF] ?? "retained_earnings"));
    const resolved = await resolveTargets(tenantId, needed, gates);
    const sums = new Map<Target, number>();
    for (const r of nominal) {
      const t = TARGET_OF[(r.account.yearEnd ?? "") as keyof typeof TARGET_OF] ?? "retained_earnings";
      sums.set(t, (sums.get(t) ?? 0) + r.netMinor);
    }
    const targets = [...sums].map(([target, amountMinor]) => {
      const acc = resolved.get(target);
      return acc ? { target, accountId: String(acc._id), code: String(acc.code ?? acc.accountCode ?? ""), name: String(acc.name ?? acc.accountName ?? ""), amountMinor } : null;
    });
    for (const g of gates) issues.push({ code: g.gate, message: g.message, items: g.items });
    nominalProposal = {
      amountMinor: nominal.reduce((s, r) => s + r.netMinor, 0),
      targets: targets.filter((t): t is NonNullable<typeof t> => t !== null),
      accountIds: nominal.map((r) => r.account.id),
      confirmed: input?.confirmNominalToRetained === true,
    };
    if (!nominalProposal.confirmed) {
      issues.push({
        code: "NOMINAL_ON_FY_START",
        message: "Go-live is 1 April, so income and expense balances belong in retained earnings. Confirm the proposed retained-earnings line to move them.",
        amountMinor: nominalProposal.amountMinor,
      });
    }
  }

  // The journal.
  const moved = new Set(nominalProposal?.confirmed ? nominalProposal.accountIds : []);
  const lineIds: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    if (moved.has(r.account.id) || r.netMinor === 0) continue;
    if (r.account.partyType) {
      for (const p of r.parties) {
        const note = [p.ref, p.date && `dated ${p.date}`, p.dueDate && `due ${p.dueDate}`].filter(Boolean).join(", ");
        lineIds.push({ accountId: r.account.id, partnerId: p.partyId, label: `Opening balance${note ? `: ${note}` : ""}`, ...side(Number(p.amountMinor)) });
      }
    } else {
      lineIds.push({ accountId: r.account.id, label: "Opening balance", ...side(r.netMinor) });
    }
  }
  for (const t of moved.size ? nominalProposal!.targets : []) {
    if (t.amountMinor !== 0) lineIds.push({ accountId: t.accountId, label: "Opening: income and expense to date moved to retained earnings", ...side(t.amountMinor) });
  }
  const debitMinor = rows.filter((r) => r.netMinor > 0).reduce((s, r) => s + r.netMinor, 0);
  const creditMinor = rows.filter((r) => r.netMinor < 0).reduce((s, r) => s - r.netMinor, 0);
  const differenceMinor = debitMinor - creditMinor;
  let differenceAccount: { id: string; code: string; name: string } | null = null;
  if (differenceMinor !== 0) {
    const od = chart.filter((a) => a.classId === "opening_difference");
    if (od.length !== 1) issues.push({ code: "OPENING_DIFFERENCE_ACCOUNT", message: "Debits and credits differ and there is no single opening-balance difference account (999920) to hold the difference." });
    else {
      differenceAccount = { id: od[0].id, code: od[0].code, name: od[0].name };
      lineIds.push({ accountId: od[0].id, label: "Opening balance difference (clear before the first close)", ...side(-differenceMinor) });
    }
  }
  const groups: Record<string, { debitMinor: number; creditMinor: number }> = {};
  for (const r of rows) {
    const g = (groups[r.account.element ?? "UNCLASSIFIED"] ??= { debitMinor: 0, creditMinor: 0 });
    if (r.netMinor > 0) g.debitMinor += r.netMinor;
    else g.creditMinor -= r.netMinor;
  }
  return { goLiveDate, debitMinor, creditMinor, differenceMinor, differenceAccount, groups, nominalProposal, issues, lineIds };
}

/** Maps an uploaded trial balance into a grid and evaluates it. */
export async function draftFromUpload(tenantId: string, rows: UploadRow[], goLiveDate: string) {
  const chart = await openingChart(tenantId);
  const mapping = mapTrialBalance(rows, chart);
  const sums = new Map<string, number>();
  for (const m of mapping.rows) if (m.accountId) sums.set(m.accountId, (sums.get(m.accountId) ?? 0) + m.debitMinor - m.creditMinor);
  const lines: OpeningLineInput[] = [...sums].map(([accountId, net]) => ({ accountId, debitMinor: Math.max(net, 0), creditMinor: Math.max(-net, 0) }));
  return { mapping, lines, evaluation: await evaluateOpening(tenantId, { goLiveDate, lines }) };
}

async function audit(tenantId: string, actor: Actor, activity: string, details: string) {
  if (!actor.userId || !mongoose.isValidObjectId(actor.userId)) return;
  await ActivityLog.create({
    tenantId, userId: actor.userId, userName: actor.userName || "unknown", userEmail: actor.userEmail || "unknown",
    userRole: actor.userRole || "unknown", activity, details, timestamp: new Date(),
  });
}

/** Posts (or re-posts, as a new version) the opening journal. 422 with every issue when the grid is not ready. */
export async function postOpening(tenantId: string, input: OpeningInput, actor: Actor) {
  if (await FiscalYearClose.exists({ tenantId })) {
    throw new OpeningError(409, "OPENING_LOCKED", "A year has been closed, so the opening balances are locked. Use Adjust balance on the account instead.");
  }
  const ev = await evaluateOpening(tenantId, input);
  if (ev.issues.length) throw new OpeningError(422, "OPENING_NOT_READY", "The opening balances cannot be posted yet.", { issues: ev.issues, differenceMinor: ev.differenceMinor });
  if (!ev.lineIds.length) throw new OpeningError(422, "OPENING_EMPTY", "Enter at least one opening balance.");
  const by = actor.userId && mongoose.isValidObjectId(actor.userId) ? actor.userId : undefined;
  const date = goLiveAt(ev.goLiveDate);

  const result = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const previous = await currentOpening(tenantId, session);
    let reversalId: unknown = null;
    if (previous) {
      // §67.5 step 7: saving again reverses the previous version and keeps it on record.
      const reversal = await createPostedJournalEntry({
        tenantId, voucherType: "journal", origin: "opening_balance", reversedEntryId: previous._id as mongoose.Types.ObjectId,
        header: { date: previous.header.date, journalType: "opening", ref: `Reverse ${previous.header.name}` },
        lineIds: previous.lineIds.map((l: any) => ({ accountId: l.accountId, ...(l.partnerId ? { partnerId: l.partnerId } : {}), label: `Reverse: ${l.label ?? ""}`, debit: l.credit, credit: l.debit })),
        ...(by ? { createdBy: by } : {}),
      }, tx, { emitEvent: false });
      reversalId = reversal._id;
      await JournalEntry.updateOne({ _id: previous._id, tenantId }, { $set: { isReversed: true, reversalEntryId: reversal._id } }, { session });
    }
    const version = (await JournalEntry.countDocuments({ tenantId, origin: "opening_balance", "header.journalType": "opening", reversedEntryId: { $exists: false } }).session(session)) + 1;
    const entry = await createPostedJournalEntry({
      tenantId, voucherType: "journal", origin: "opening_balance",
      header: { date, journalType: "opening", ref: `Opening balances v${version} at ${ev.goLiveDate}` },
      lineIds: ev.lineIds,
      ...(by ? { createdBy: by } : {}),
    }, tx, { emitEvent: false });
    await AccountingSettings.updateOne({ tenantId }, { $set: { "openingBalances.goLiveDate": date } }, { upsert: true, session });
    return { journalId: String(entry._id), name: entry.header.name, version, reversalId: reversalId ? String(reversalId) : null };
  });
  await audit(tenantId, actor, "opening_balances_posted", `Opening balances v${result.version} at ${ev.goLiveDate}: journal ${result.journalId}${result.reversalId ? `, reversed ${result.reversalId}` : ""}`).catch(() => {});
  return { ...result, goLiveDate: ev.goLiveDate, differenceMinor: ev.differenceMinor };
}
