/**
 * SCR-04 (PRD §61.13.2): a goal such as "Close November and tell me what moved margin" becomes the eight steps of a month
 * end, each with its state now. Every state is read from the documents themselves, never from the close run's own task
 * list, which marks some tasks done without checking them. A step that can't be read says "Not checked".
 */
import mongoose from "mongoose";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { businessDate } from "@/lib/accounting/reportDate";
import { runSchedule, SELF_POSTING_SCHEDULES } from "@/lib/accounting/scheduledEntries";
import { ASSET_DEPRECIATION_EVENT } from "@/lib/accounting/assetDepreciation";
import { processBankStatementWithMatcher } from "@/lib/agents/bankMatcher";
import { buildVarianceCommentary, periodBounds } from "@/lib/agents/closeManager";
import { CloseOrchestratorError, ensureCloseRun, orchestrateCloseRun } from "@/lib/agents/proactive/closeOrchestrator";
import { isKilled } from "@/lib/agents/proactive/killSwitches";
import { withoutCodes } from "@/lib/finance/homeDecisions";
import { DOCUMENT_STATUS, PERIOD_CLOSING_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import AiSchedule, { AI_SCHEDULE_PERIOD_STATUS, AI_SCHEDULE_STATUS } from "@/models/ai/AiSchedule";
import CloseRun, { type ICloseRun } from "@/models/ai/CloseRun";
import Asset from "@/models/finance/Asset";
import BankStatement from "@/models/finance/BankStatement";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PeriodClosing from "@/models/finance/PeriodClosing";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { SalesInvoice } from "@/models/sales/SalesInvoice";

export type CloseStepState = "Done" | "Needs you" | "Waiting" | "Not checked";
export type CloseAction = "soft_close" | "request_lock" | "decide_lock";

export interface CloseStep {
  id: string;
  title: string;
  by: string;
  state: CloseStepState;
  result: string;
  href?: string;
  /** What this viewer may decide here now. */
  action?: CloseAction;
}

export interface ClosePlan {
  period: string;
  label: string;
  goal: { text: string; askedBy?: string; askedAt?: string } | null;
  started: boolean;
  steps: CloseStep[];
  lockRequestId: string | null;
  /** Null when it could not be read. */
  soFar: { entriesPosted: number | null; bankLinesMatched: number | null };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const inr = (minor: number) => `₹${(Math.abs(minor) / 100).toLocaleString("en-IN")}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function closePeriodLabel(year: number, month: number, withYear = true) {
  const name = MONTHS[month - 1][0].toUpperCase() + MONTHS[month - 1].slice(1);
  return withYear ? `${name} ${year}` : name;
}

/** The month a goal names; without a year, the latest one that has started. A goal without a month is asked about. */
export function parseCloseGoal(text: string, today = businessDate(new Date())!): { year: number; month: number } {
  const [ty, tm] = today.split("-").map(Number);
  const lower = text.toLowerCase();
  const iso = lower.match(/\b(20\d{2})-(0[1-9]|1[0-2])\b/);
  const names = [...lower.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december)\b(?:\s+(20\d{2})\b)?/g)];
  // "may" is also a verb, so another month in the sentence wins.
  const named = names.find((m) => m[1] !== "may") ?? names[0];
  let year: number, month: number;
  if (iso) [year, month] = [Number(iso[1]), Number(iso[2])];
  else if (named) {
    month = MONTHS.findIndex((m) => m.startsWith(named[1].slice(0, 3))) + 1;
    year = named[2] ? Number(named[2]) : month > tm ? ty - 1 : ty;
  } else if (/\b(last|previous) month\b/.test(lower)) [year, month] = tm === 1 ? [ty - 1, 12] : [ty, tm - 1];
  else if (/\bthis month\b/.test(lower)) [year, month] = [ty, tm];
  else throw new CloseOrchestratorError(422, "PERIOD_REQUIRED", 'Which month? Name it, such as "Close November and tell me what moved margin".');
  if (year > ty || (year === ty && month > tm)) throw new CloseOrchestratorError(422, "PERIOD_NOT_STARTED", `${closePeriodLabel(year, month)} has not started yet.`);
  return { year, month };
}

type Facts = { state: CloseStepState; result: string; href?: string; action?: CloseAction };

async function documentsStep(tenantId: string, range: { $gte: Date; $lte: Date }): Promise<Facts> {
  const unposted = [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED];
  const [bills, invoices, sales, expenses, journals] = await Promise.all([
    Invoice.countDocuments({ tenantId, moveType: "in_invoice", state: { $in: unposted }, invoiceDate: range }),
    Invoice.countDocuments({ tenantId, moveType: "out_invoice", state: { $in: unposted }, invoiceDate: range }),
    SalesInvoice.countDocuments({ tenantId, invoiceDate: range, status: { $ne: SALES_INVOICE_STATUS.CANCELLED }, $or: [{ status: SALES_INVOICE_STATUS.DRAFT }, { "journalEntryIds.0": { $exists: false } }] }),
    Expense.countDocuments({ tenantId, expenseDate: range, journalEntryId: null, status: { $nin: ["rejected", "cancelled"] } }),
    JournalEntry.countDocuments({ tenantId, "header.date": range, status: { $in: unposted } }),
  ]);
  const open: Array<[number, string, string]> = [
    [bills, "bill", "/finance/bills"], [invoices + sales, "invoice", "/finance/invoices"],
    [expenses, "expense", "/finance/expenses"], [journals, "journal", "/finance/accounting/journal-entries"],
  ];
  const left = open.filter(([n]) => n);
  return left.length
    ? { state: "Needs you", result: `Not posted yet: ${left.map(([n, what]) => plural(n, what)).join(", ")}`, href: left[0][2] }
    : { state: "Done", result: "Every bill, invoice, expense and journal is posted" };
}

const statementsOf = (tenantId: string, range: { $gte: Date; $lte: Date }) => ({
  tenantId, status: { $ne: DOCUMENT_STATUS.CANCELLED }, $or: [{ "header.date": range }, { lineIds: { $elemMatch: { date: range } } }],
});

async function bankLines(tenantId: string, range: { $gte: Date; $lte: Date }) {
  const statements = await BankStatement.find(statementsOf(tenantId, range)).select("header.date lineIds.date lineIds.isReconciled").lean<any[]>();
  const within = (d: unknown) => +new Date(d as Date) >= +range.$gte && +new Date(d as Date) <= +range.$lte;
  const lines = statements.flatMap((s) => (s.lineIds ?? []).filter((l: any) => within(s.header?.date) || within(l.date)));
  return { statements: statements.length, matched: lines.filter((l) => l.isReconciled).length, open: lines.filter((l) => !l.isReconciled).length };
}

function bankStep(bank: Awaited<ReturnType<typeof bankLines>>, started: boolean): Facts {
  if (!bank.statements) return { state: "Not checked", result: "No bank statement covers this month", href: "/finance/accounting/banking" };
  if (!bank.open) return { state: "Done", result: `${plural(bank.matched, "line")} matched` };
  return { state: started ? "Needs you" : "Waiting", result: `${bank.matched} matched, ${bank.open} still to match`, href: "/finance/accounting/bank-reconciliation" };
}

async function schedulesStep(tenantId: string, range: { $gte: Date; $lte: Date }, started: boolean): Promise<Facts & { posted: number }> {
  const [schedules, assets, entries] = await Promise.all([
    AiSchedule.find({ tenantId, scheduleType: { $in: SELF_POSTING_SCHEDULES }, status: { $nin: [AI_SCHEDULE_STATUS.CANCELLED] } }).select("status approvedBy sourceRef periods").lean<any[]>(),
    Asset.find({ tenantId, status: { $in: ["running", DOCUMENT_STATUS.POSTED] }, purchaseDate: { $lte: range.$lte } }).select("_id").lean<any[]>(),
    JournalEntry.distinct("source.docId", { tenantId, status: DOCUMENT_STATUS.POSTED, "source.eventType": ASSET_DEPRECIATION_EVENT, "header.date": range }),
  ]);
  const due = (s: any) => (s.periods ?? []).filter((p: any) => p.status !== AI_SCHEDULE_PERIOD_STATUS.POSTED && p.status !== AI_SCHEDULE_PERIOD_STATUS.SKIPPED && +new Date(p.dueDate) <= +range.$lte).length;
  const count = (rows: any[]) => rows.reduce((n, s) => n + due(s), 0);
  const approved = schedules.filter((s) => s.status === AI_SCHEDULE_STATUS.APPROVED && s.approvedBy);
  const ready = count(approved);
  const unapproved = count(schedules.filter((s) => !approved.includes(s)));
  const posted = schedules.flatMap((s) => s.periods ?? []).filter((p: any) => p.status === AI_SCHEDULE_PERIOD_STATUS.POSTED && +new Date(p.dueDate) >= +range.$gte && +new Date(p.dueDate) <= +range.$lte).length;
  const covered = new Set([...entries.map(String), ...schedules.map((s) => String(s.sourceRef?.id))]);
  const bare = assets.filter((a) => !covered.has(String(a._id))).length;

  const asks = [
    unapproved ? `${plural(unapproved, "entry", "entries")} on schedules nobody approved` : "",
    bare ? `${plural(bare, "asset")} without depreciation this month` : "",
    ready && started ? `${plural(ready, "entry", "entries")} could not be posted` : "",
  ].filter(Boolean);
  if (asks.length) return { posted, state: "Needs you", result: asks.join(", "), href: "/finance/accounting/fixed-assets" };
  if (ready) return { posted, state: "Waiting", result: `${plural(ready, "entry", "entries")} to post` };
  return { posted, state: "Done", result: posted ? `${plural(posted, "entry", "entries")} posted` : "Nothing was due" };
}

async function accrualStep(tenantId: string, end: Date): Promise<Facts> {
  const orders = await PurchaseOrder.find({ tenantId, dateOrder: { $lte: end }, status: { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] }, "orderLines.receivedQty": { $gt: 0 } })
    .select("orderLines.receivedQty orderLines.billedQty orderLines.priceUnit").lean<any[]>();
  const unbilled = orders.map((o) => (o.orderLines ?? []).reduce((sum: number, l: any) => sum + Math.round(Math.max((l.receivedQty || 0) - (l.billedQty || 0), 0) * (l.priceUnit || 0) * 100), 0)).filter(Boolean);
  return unbilled.length
    ? { state: "Needs you", result: `${inr(unbilled.reduce((a, b) => a + b, 0))} received on ${plural(unbilled.length, "order")} but not billed. Add the bill or an accrual.`, href: "/finance/purchase-orders" }
    : { state: "Done", result: "Everything received on orders is billed. Services without an order are not checked." };
}

async function marginStep(tenantId: string, year: number, month: number): Promise<Facts> {
  const b = periodBounds(year, month);
  const day = (d: Date) => d.toISOString().slice(0, 10); // bounds are UTC midnights
  const read = async (from: Date, to: Date) => {
    const s = await buildStatement({ tenantId, type: "pl", view: "management", from: day(from), to: day(to) });
    const row = (id: string) => s.rows.find((r) => r.id === id)?.cells[0]?.amountMinor ?? null;
    return { revenue: row("pl.mgmt.revenue"), gross: row("pl.mgmt.gross_profit") };
  };
  const [now, before, moves] = await Promise.all([read(b.periodStart, b.periodEnd), read(b.priorStart, b.priorEnd), buildVarianceCommentary(tenantId, year, month, 12)]);
  if (now.revenue === null || now.gross === null) return { state: "Not checked", result: "The profit and loss could not be read" };
  if (now.revenue <= 0) return { state: "Done", result: "No revenue is posted this month, so there is no margin to explain" };
  const pct = (m: { revenue: number; gross: number }) => Math.round((m.gross / m.revenue) * 1000) / 10;
  const current = pct(now as { revenue: number; gross: number });
  const prior = before.revenue && before.revenue > 0 && before.gross !== null ? pct(before as { revenue: number; gross: number }) : null;
  const priorName = closePeriodLabel(b.priorYear, b.priorMonth, false);
  const change = prior === null ? `${priorName} has no revenue to compare` : current === prior ? `the same as ${priorName}` : `${current > prior ? "up" : "down"} ${Math.abs(Math.round((current - prior) * 10) / 10)} points from ${priorName}`;
  const top = moves.filter((m) => m.group === "income" || m.group === "expense").slice(0, 3)
    .map((m) => `${m.accountName} ${m.variance >= 0 ? "up" : "down"} ${inr(m.varianceMinor)}${m.topDriverLabel ? ` (${m.topDriverLabel})` : ""}`);
  return { state: "Done", result: `Gross margin ${current}%, ${change}.${top.length ? ` Largest income and cost changes: ${top.join("; ")}.` : ""}`, href: "/finance/accounting/statements/pl" };
}

/** The plan and its state now. Reads only. */
export async function closePlan(tenantId: string, year: number, month: number, viewerId: string, today = businessDate(new Date())!): Promise<ClosePlan> {
  const b = periodBounds(year, month);
  const range = { $gte: b.periodStart, $lte: b.periodEnd };
  const name = closePeriodLabel(year, month, false);
  const [run, closing] = await Promise.all([
    CloseRun.findOne({ tenantId, entityKey: "default", period: b.period }).lean<ICloseRun | null>(),
    PeriodClosing.findOne({ tenantId, fiscalYear: year, month }).select("status coApprovedBy").lean<any>(),
  ]);
  const started = Boolean(run?.goal);
  const request = run?.lockApprovalRequestId
    ? await PlatformApprovalRequest.findOne({ _id: run.lockApprovalRequestId, tenantId, status: "pending" }).select("requestedBy").lean<any>()
    : null;

  const safe = async <T,>(what: string, read: Promise<T>): Promise<T | null> => read.catch((err) => {
    console.error(`[close-plan] ${what}`, err);
    return null;
  });
  const [documents, bank, schedules, accruals, margin] = await Promise.all([
    safe("documents", documentsStep(tenantId, range)),
    safe("bank", bankLines(tenantId, range)),
    safe("schedules", schedulesStep(tenantId, range, started)),
    safe("accruals", accrualStep(tenantId, b.periodEnd)),
    safe("margin", marginStep(tenantId, year, month)),
  ]);
  const unread: Facts = { state: "Not checked", result: "This could not be read. Try again." };

  // The older two-person lock on this page writes only the period row.
  const locked = run?.status === "locked" || (closing?.status === PERIOD_CLOSING_STATUS.LOCKED && Boolean(closing.coApprovedBy));
  const softClosed = locked || run?.status === "soft_closed" || run?.status === "closed";
  const ended = today > b.periodEnd.toISOString().slice(0, 10);
  const blockers = [...new Set((run?.blockers ?? []).map((x) => withoutCodes(x.label, true)))];
  const soft: Facts = softClosed
    ? { state: "Done", result: `${name} is soft-closed` }
    : !ended
      ? { state: "Waiting", result: `${name} has not ended yet` }
      : run?.status === "ready_for_review"
        ? { state: "Needs you", result: "Every hard check passed", action: "soft_close" }
        : { state: "Waiting", result: started && blockers.length ? `Held by: ${blockers.slice(0, 3).join("; ")}${blockers.length > 3 ? ` and ${blockers.length - 3} more` : ""}` : "Runs after the steps above" };
  const lock: Facts = locked
    ? { state: "Done", result: `${name} is locked` }
    : request
      ? String(request.requestedBy) === viewerId
        ? { state: "Waiting", result: "You asked for the lock. A second person must approve it." }
        : { state: "Needs you", result: "A colleague asked for the lock. Your approval locks the month.", action: "decide_lock" }
      : softClosed
        ? { state: "Needs you", result: "Two people must agree. Ask for the lock, then a second person approves.", action: "request_lock" }
        : { state: "Waiting", result: "After the soft-close" };

  const step = (id: string, title: string, by: string, facts: Facts | null): CloseStep => {
    const { state, result, href, action } = facts ?? unread;
    return { id, title, by, state, result, ...(href ? { href } : {}), ...(action ? { action } : {}) };
  };
  return {
    period: b.period,
    label: closePeriodLabel(year, month),
    goal: run?.goal ? { text: run.goal.text, askedBy: run.goal.askedBy, askedAt: new Date(run.goal.askedAt).toISOString() } : null,
    started,
    steps: [
      step("documents", `Check every ${name} document is posted`, "Books health", documents),
      step("bank", "Finish bank reconciliation", "Bank", bank && bankStep(bank, started)),
      step("schedules", "Post depreciation and prepaid expenses", "Close", schedules),
      step("accruals", `Accrue unbilled ${name} costs`, "Close", accruals),
      step("gst", "Match input GST to GSTR-2B", "GST", { state: "Not checked", result: "Aupulens has no GSTR-2B for this month. Compare it on the GST portal.", href: "/finance/gst" }),
      step("margin", "Explain the change in gross margin", "Aupulens", margin),
      step("soft_close", `Soft-close ${name}`, "You", soft),
      step("lock", `Lock ${name}`, "You and a second person", lock),
    ],
    lockRequestId: request ? String(run!.lockApprovalRequestId) : null,
    soFar: { entriesPosted: schedules?.posted ?? null, bankLinesMatched: bank?.matched ?? null },
  };
}

/** The latest close someone asked for, so the page opens on it. */
export async function latestClosePlan(tenantId: string, viewerId: string) {
  const run = await CloseRun.findOne({ tenantId, entityKey: "default", goal: { $exists: true } }).sort({ "goal.askedAt": -1 }).select("fiscalYear month").lean<ICloseRun | null>();
  return run ? closePlan(tenantId, run.fiscalYear, run.month, viewerId) : null;
}

/**
 * Runs the steps that need nobody: schedules a person already approved, bank matching within the bank agent's own limits,
 * then the hard checks. It never soft-closes or locks. Running it again only does what is left.
 */
export async function runClosePlan(tenantId: string, year: number, month: number, goal: string, actor: { id: string; name?: string }) {
  if ((await isKilled(tenantId, { agentId: "close-manager" })).killed) {
    throw new CloseOrchestratorError(409, "PAUSED", "Automatic work is paused for this company. An admin can turn it back on.");
  }
  const run = await ensureCloseRun(tenantId, year, month, { defaultOwnerId: actor.id });
  if (["soft_closed", "closed", "locked"].includes(run.status)) {
    throw new CloseOrchestratorError(409, "ALREADY_CLOSED", `${closePeriodLabel(year, month)} is already closed.`);
  }
  await CloseRun.updateOne({ _id: run._id, tenantId }, { $set: { goal: { text: goal.slice(0, 300), askedBy: actor.name, askedAt: new Date() } } });

  const b = periodBounds(year, month);
  const upTo = new Date(Math.min(+b.periodEnd, Date.now()));
  const problems: string[] = [];
  const schedules = await AiSchedule.find({
    tenantId, status: AI_SCHEDULE_STATUS.APPROVED, scheduleType: { $in: SELF_POSTING_SCHEDULES },
    periods: { $elemMatch: { status: AI_SCHEDULE_PERIOD_STATUS.PENDING, dueDate: { $lte: upTo } } },
  }).select("_id").lean();
  for (const s of schedules) problems.push(...(await runSchedule(tenantId, s._id, upTo)).held);

  const statements = await BankStatement.find({ ...statementsOf(tenantId, { $gte: b.periodStart, $lte: b.periodEnd }), "lineIds.isReconciled": { $ne: true } }).select("_id header.name").lean<any[]>();
  for (const st of statements) {
    try {
      await processBankStatementWithMatcher({ tenantId, statementId: String(st._id), actingUserId: mongoose.isValidObjectId(actor.id) ? actor.id : undefined });
    } catch (err) {
      console.error("[close-plan] bank matching", err);
      problems.push(`${st.header?.name ?? "A bank statement"} could not be matched`);
    }
  }
  const { stoppedAtKillSwitch } = await orchestrateCloseRun(tenantId, year, month, { defaultOwnerId: actor.id });
  if (stoppedAtKillSwitch) problems.push("Automatic work was paused before the checks finished");
  return problems.map((p) => withoutCodes(p, true));
}
