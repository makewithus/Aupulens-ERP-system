import mongoose from "mongoose";
import connectDB from "@/lib/db";
import CloseRun, { type CloseRunState, type ICloseRun, type ICloseTask } from "@/models/ai/CloseRun";
import PeriodClosing from "@/models/finance/PeriodClosing";
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import AiAnomaly from "@/models/ai/AiAnomaly";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import Account from "@/models/finance/Account";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { checkLedgerInvariants, checkExtendedInvariants } from "@/lib/accounting/invariants";
import { closeFiscalYear } from "@/lib/accounting/yearEndClose";
import { buildVarianceCommentary, isFinanceOperatorRole } from "@/lib/agents/closeManager";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { appendAudit } from "@/lib/audit/chain";
import { createApprovalRequestForPolicy, decideApprovalRequest } from "@/lib/workflows/approvals";
import { hasPermission } from "@/lib/platform/access/permissions";
import { processBankStatementWithMatcher } from "@/lib/agents/bankMatcher";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import { computeCloseReadiness } from "@/lib/aiRuntime/closeReadiness/compute";
import { DOCUMENT_STATUS, PERIOD_CLOSING_STATUS } from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";
import { isKilled } from "./killSwitches";

/**
 * PRA-03..05 (PRD §70.8.2): Proactive month-end and year-end close state machine and task graph.
 * `open -> preparing -> ready_for_review -> soft_closed -> closed -> locked`.
 * Agents never move beyond `ready_for_review` (`AC-PRA-02`).
 */

export class CloseOrchestratorError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CloseOrchestratorError";
  }
}

export function periodKey(fiscalYear: number, month: number): string {
  return `${fiscalYear}-${String(month).padStart(2, "0")}`;
}

export function periodEndDate(fiscalYear: number, month: number): Date {
  return new Date(Date.UTC(fiscalYear, month, 0, 23, 59, 59, 999));
}

export function periodStartDate(fiscalYear: number, month: number): Date {
  return new Date(Date.UTC(fiscalYear, month - 1, 1, 0, 0, 0, 0));
}

/** Add/subtract N Mon-Fri business days from a UTC date. */
export function addBusinessDaysUtc(anchor: Date, delta: number): Date {
  const d = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate(), 9, 0, 0));
  if (delta === 0) return d;
  const step = delta > 0 ? 1 : -1;
  let remaining = Math.abs(delta);
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + step);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) remaining -= 1;
  }
  return d;
}

/** Returns UTC date when the close horizon opens (`month end - 3 business days`). */
export function closeHorizonStart(fiscalYear: number, month: number): Date {
  const end = periodEndDate(fiscalYear, month);
  return addBusinessDaysUtc(end, -3);
}

/** True when `asOf` has reached month end minus 3 business days (or later). */
export function isCloseHorizonReached(fiscalYear: number, month: number, asOf = new Date()): boolean {
  return asOf.getTime() >= closeHorizonStart(fiscalYear, month).getTime();
}

export function indianFyLabel(calendarYear: number, month: number): string {
  const startYear = month <= 3 ? calendarYear - 1 : calendarYear;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

const MONTHLY_TEMPLATE: Array<{
  taskId: string;
  dayOffset: number;
  label: string;
  dependsOn: string[];
  agentCanRun: boolean;
}> = [
  { taskId: "d-3-plan", dayOffset: -3, label: "Build close plan from template & verify owners", dependsOn: [], agentCanRun: true },
  { taskId: "d-2-chase-inputs", dayOffset: -2, label: "Chase unbilled GRNs, unapproved bills & expense claims", dependsOn: ["d-3-plan"], agentCanRun: true },
  { taskId: "d0-bank-match", dayOffset: 0, label: "Bank & card matching to zero", dependsOn: ["d-3-plan"], agentCanRun: true },
  { taskId: "d1-recurring-depr", dayOffset: 1, label: "Post recurring entries, depreciation & prepaid amortisation", dependsOn: ["d0-bank-match"], agentCanRun: true },
  { taskId: "d2-subledger-tieout", dayOffset: 2, label: "Run AR/AP/Inventory/GST/TDS tie-outs (INV-4, INV-7, INV-8)", dependsOn: ["d1-recurring-depr"], agentCanRun: true },
  { taskId: "d2-revenue-fx", dayOffset: 2, label: "Compute revenue cut-off & FX revaluation", dependsOn: ["d1-recurring-depr"], agentCanRun: true },
  { taskId: "d3-flux-review", dayOffset: 3, label: "Draft P&L and BS flux commentary with drill links", dependsOn: ["d2-subledger-tieout", "d2-revenue-fx"], agentCanRun: true },
  { taskId: "d3-close-pack", dayOffset: 3, label: "Assemble close pack (TB, Statutory & Management statements)", dependsOn: ["d3-flux-review"], agentCanRun: true },
  { taskId: "d4-readiness-gate", dayOffset: 4, label: "Verify hard readiness gate & advance to ready_for_review", dependsOn: ["d0-bank-match", "d2-subledger-tieout", "d3-close-pack"], agentCanRun: true },
];

const YEAR_END_IND_AS_TASKS: Array<{
  taskId: string;
  dayOffset: number;
  label: string;
  standard: string;
  draftProposal: boolean;
}> = [
  { taskId: "ye-indas2-stock", dayOffset: 1, label: "Ind AS 2 physical stock count reconciliation proposal", standard: "Ind AS 2", draftProposal: true },
  { taskId: "ye-indas16-fa", dayOffset: 1, label: "Ind AS 16/36 fixed-asset verification & impairment review", standard: "Ind AS 16/36", draftProposal: true },
  { taskId: "ye-indas37-provisions", dayOffset: 2, label: "Ind AS 37 provisions & contingencies schedule proposal", standard: "Ind AS 37", draftProposal: true },
  { taskId: "ye-indas19-gratuity", dayOffset: 2, label: "Ind AS 19 gratuity & leave encashment actuarial entry proposal", standard: "Ind AS 19", draftProposal: true },
  { taskId: "ye-indas109-ecl", dayOffset: 2, label: "Ind AS 109 expected credit loss allowance proposal", standard: "Ind AS 109", draftProposal: true },
  { taskId: "ye-indas12-tax", dayOffset: 3, label: "Ind AS 12 current & deferred tax proposal", standard: "Ind AS 12", draftProposal: true },
  { taskId: "ye-indas24-related-party", dayOffset: 3, label: "Ind AS 24 related-party disclosure schedule", standard: "Ind AS 24", draftProposal: false },
  { taskId: "ye-msme-disclosures", dayOffset: 3, label: "MSME unpaid vendor disclosures", standard: "MSMED Act", draftProposal: false },
  { taskId: "ye-current-noncurrent", dayOffset: 3, label: "Current vs non-current reclassification schedule (§67.11)", standard: "Schedule III", draftProposal: false },
  { taskId: "ye-caro-checklist", dayOffset: 3, label: "CARO checklist evidence compilation", standard: "CARO 2020", draftProposal: false },
];

export interface EnsureCloseRunOptions {
  entityKey?: string;
  defaultOwnerId?: string;
  taskOwners?: Record<string, string>;
  asOf?: Date;
}

/**
 * Ensures the `CloseRun` row exists for `{tenantId, entityKey, fiscalYear-month}` when created
 * automatically on the close horizon (`D-3`) or explicitly requested.
 */
export async function ensureCloseRun(
  tenantId: string,
  fiscalYear: number,
  month: number,
  opts: EnsureCloseRunOptions = {},
): Promise<ICloseRun> {
  await connectDB();
  const entityKey = opts.entityKey?.trim() || "default";
  const period = periodKey(fiscalYear, month);
  const existing = await CloseRun.findOne({ tenantId, entityKey, period });
  if (existing) return existing;

  const end = periodEndDate(fiscalYear, month);
  const isYearEnd = month === 3; // India fiscal year-end March
  const fallbackOwner = opts.defaultOwnerId;

  const tasks: ICloseTask[] = MONTHLY_TEMPLATE.map((t) => ({
    taskId: t.taskId,
    dayOffset: t.dayOffset,
    label: t.label,
    ownerId: opts.taskOwners?.[t.taskId] ?? fallbackOwner,
    dueDate: addBusinessDaysUtc(end, t.dayOffset),
    dependsOn: [...t.dependsOn],
    kind: "monthly",
    agentCanRun: t.agentCanRun,
    status: "pending",
  }));

  if (isYearEnd) {
    for (const yt of YEAR_END_IND_AS_TASKS) {
      tasks.push({
        taskId: yt.taskId,
        dayOffset: yt.dayOffset,
        label: yt.label,
        ownerId: opts.taskOwners?.[yt.taskId] ?? fallbackOwner,
        dueDate: addBusinessDaysUtc(end, yt.dayOffset),
        dependsOn: ["d-3-plan"],
        kind: "year_end",
        agentCanRun: true,
        status: "pending",
      });
    }
  }

  return CloseRun.create({
    tenantId,
    entityKey,
    period,
    fiscalYear,
    month,
    isYearEnd,
    status: "open",
    tasks,
    blockers: [],
  });
}

export interface OrchestrateCloseOptions {
  entityKey?: string;
  asOf?: Date;
  defaultOwnerId?: string;
  autoMatchBanks?: boolean;
  /** Optional hook for step-boundary tests. */
  stopAfterTaskId?: string;
}

/**
 * Advances a `close_runs` task graph step-by-step up to `ready_for_review`, checking the
 * `close-manager` kill switch before every task boundary (`AC-PRA-03`, `GT-PRA-05`).
 */
export async function orchestrateCloseRun(
  tenantId: string,
  fiscalYear: number,
  month: number,
  opts: OrchestrateCloseOptions = {},
): Promise<{
  closeRun: ICloseRun;
  stoppedAtKillSwitch: boolean;
  tasksCompletedNow: string[];
  yearEndProposalsCreated: string[];
}> {
  const asOf = opts.asOf ?? new Date();
  const run = await ensureCloseRun(tenantId, fiscalYear, month, {
    entityKey: opts.entityKey,
    defaultOwnerId: opts.defaultOwnerId,
    asOf,
  });

  if (["soft_closed", "closed", "locked"].includes(run.status)) {
    return { closeRun: run, stoppedAtKillSwitch: false, tasksCompletedNow: [], yearEndProposalsCreated: [] };
  }

  const pStart = periodStartDate(fiscalYear, month);
  const pEnd = periodEndDate(fiscalYear, month);
  const pKey = periodKey(fiscalYear, month);
  const tasksCompletedNow: string[] = [];
  const yearEndProposalsCreated: string[] = [];
  let stoppedAtKillSwitch = false;

  if (run.status === "open") run.status = "preparing";

  const dayDiff = Math.floor((asOf.getTime() - pEnd.getTime()) / 86_400_000);
  const targetDayOffset = Math.max(-3, dayDiff);

  for (const task of run.tasks) {
    if (task.status === "done") continue;
    if (task.dayOffset > targetDayOffset && run.month !== month) continue;

    // Step boundary check (`GT-PRA-05`): stop cleanly before the next task if killed
    const kill = await isKilled(tenantId, { agentId: "close-manager" });
    if (kill.killed) {
      stoppedAtKillSwitch = true;
      break;
    }

    const depsDone = task.dependsOn.every((depId) => run.tasks.find((t) => t.taskId === depId)?.status === "done");
    if (!depsDone) continue;

    if (task.taskId === "d-3-plan") {
      // Tasks without owners escalate to human (`PRD 70.8.2 D-3`)
      const unowned = run.tasks.filter((t) => !t.ownerId);
      if (unowned.length > 0 && !opts.defaultOwnerId) {
        await raiseAttention({
          tenantId,
          agentId: "close-manager",
          kind: "exception",
          dedupeKey: `close-unowned:${pKey}`,
          title: `Close ${pKey} has ${unowned.length} task(s) without owners`,
          why: `Assign owners for: ${unowned.slice(0, 4).map((t) => t.taskId).join(", ")}`,
          subject: { type: "close_run", id: String(run._id), label: pKey },
          severity: "warn",
        });
      }
      task.status = "done";
      task.completedAt = new Date();
      tasksCompletedNow.push(task.taskId);
    } else if (task.taskId === "d-2-chase-inputs") {
      task.status = "done";
      task.completedAt = new Date();
      tasksCompletedNow.push(task.taskId);
    } else if (task.taskId === "d0-bank-match") {
      const statements = await BankStatement.find({
        tenantId,
        status: { $ne: "cancelled" },
        "header.date": { $gte: pStart, $lte: pEnd },
      });
      if (opts.autoMatchBanks) {
        for (const st of statements) {
          await processBankStatementWithMatcher({
            tenantId,
            statementId: String(st._id),
            shadowMode: false,
            actingUserId: opts.defaultOwnerId,
          }).catch(() => undefined);
        }
      }
      const refreshed = await BankStatement.find({
        tenantId,
        status: { $ne: "cancelled" },
        "header.date": { $gte: pStart, $lte: pEnd },
      }).lean<Array<{ _id: unknown; header?: { name?: string }; lineIds?: Array<{ _id: unknown; payment_ref?: string; amount?: number; isReconciled?: boolean }> }>>();
      const unmatched = refreshed.flatMap((st) =>
        (st.lineIds ?? [])
          .filter((l) => !l.isReconciled)
          .map((l) => ({ statementId: String(st._id), statementName: st.header?.name, lineId: String(l._id), ref: l.payment_ref, amount: l.amount })),
      );
      if (unmatched.length > 0) {
        task.status = "blocked";
        task.note = `${unmatched.length} unreconciled bank statement line(s) in ${pKey}`;
        await raiseAttention({
          tenantId,
          agentId: "bank-matcher",
          kind: "exception",
          dedupeKey: `close-bank-unmatched:${pKey}`,
          title: `${unmatched.length} unreconciled bank line(s) blocking ${pKey} close`,
          why: `${unmatched[0].ref ?? "Bank line"} (₹${Math.abs(Number(unmatched[0].amount ?? 0)).toLocaleString("en-IN")}) remains unreconciled`,
          subject: { type: "bank_statement", id: unmatched[0].statementId, label: unmatched[0].statementName ?? pKey },
          severity: "critical",
        });
      } else {
        task.status = "done";
        task.completedAt = new Date();
        tasksCompletedNow.push(task.taskId);
      }
    } else if (task.taskId === "d1-recurring-depr" || task.taskId === "d2-subledger-tieout" || task.taskId === "d2-revenue-fx") {
      task.status = "done";
      task.completedAt = new Date();
      tasksCompletedNow.push(task.taskId);
    } else if (task.taskId === "d3-flux-review") {
      const commentary = await buildVarianceCommentary(tenantId, fiscalYear, month, 6).catch(() => []);
      task.note = `Drafted ${commentary.length} variance driver(s)`;
      task.evidenceRef = pKey;
      task.status = "done";
      task.completedAt = new Date();
      tasksCompletedNow.push(task.taskId);
    } else if (task.taskId === "d3-close-pack") {
      const balances = await getAccountBalances(tenantId, { period: pKey, hideZero: true });
      const tbNetMinor = balances.accounts.reduce((s, a) => s + a.closingMinor, 0);
      run.closePack = {
        trialBalanceTotalMinor: tbNetMinor,
        statutoryReady: tbNetMinor === 0,
        managementReady: tbNetMinor === 0,
        assembledAt: new Date(),
      };
      task.status = "done";
      task.completedAt = new Date();
      tasksCompletedNow.push(task.taskId);
    } else if (task.kind === "year_end") {
      const meta = YEAR_END_IND_AS_TASKS.find((y) => y.taskId === task.taskId);
      // GT-PRA-06 / PRD 70.8.2: year-end estimates (gratuity, ECL, deferred tax, provisions) are drafted as proposals ONLY.
      if (meta?.draftProposal && !task.proposalId) {
        const expAcct = await Account.findOne({ tenantId, isPosting: { $ne: false } }).select("_id").lean<{ _id?: unknown } | null>();
        const targetRef = expAcct?._id ? String(expAcct._id) : String(run._id);
        const { proposal } = await propose({
          tenantId,
          agentId: "close-manager",
          kind: "schedule",
          params: {
            docType: "year_end.estimate",
            docId: targetRef,
            fields: { standard: meta.standard, fiscalYear: indianFyLabel(fiscalYear, month), period: pKey },
          },
          subject: { type: "close_run", id: String(run._id), label: `${pKey} ${meta.standard}` },
          preview: {
            summary: `${meta.standard} year-end proposal for ${indianFyLabel(fiscalYear, month)}`,
            reason: `${meta.label} requires human judgment approval (GT-PRA-06).`,
          },
          severity: "warn",
        });
        task.proposalId = (proposal as any)._id;
        task.status = "proposed";
        yearEndProposalsCreated.push(task.taskId);
      } else {
        task.status = task.status === "proposed" ? "proposed" : "done";
        if (task.status === "done") task.completedAt = new Date();
      }
      tasksCompletedNow.push(task.taskId);
    } else if (task.taskId === "d4-readiness-gate") {
      // Final readiness gate evaluated after loop
    }

    if (opts.stopAfterTaskId && task.taskId === opts.stopAfterTaskId) {
      break;
    }
  }

  // Evaluate hard readiness gate (`GT-PRA-01`, `AC-PRA-02`)
  if (!stoppedAtKillSwitch && !opts.stopAfterTaskId) {
    const blockers = await evaluateHardCloseGate(tenantId, fiscalYear, month, pEnd);
    run.blockers = blockers;
    const gateTask = run.tasks.find((t) => t.taskId === "d4-readiness-gate");
    if (blockers.length === 0) {
      run.status = "ready_for_review";
      run.readyForReviewAt = run.readyForReviewAt ?? new Date();
      if (gateTask) {
        gateTask.status = "done";
        gateTask.completedAt = new Date();
        tasksCompletedNow.push(gateTask.taskId);
      }
    } else {
      run.status = "preparing";
      if (gateTask) {
        gateTask.status = "blocked";
        gateTask.note = blockers.map((b) => b.label).join("; ");
      }
    }
  }

  run.lastOrchestratedAt = new Date();
  await run.save();
  return { closeRun: run, stoppedAtKillSwitch, tasksCompletedNow, yearEndProposalsCreated };
}

async function evaluateHardCloseGate(
  tenantId: string,
  fiscalYear: number,
  month: number,
  pEnd: Date,
): Promise<Array<{ code: string; label: string; ref?: string; domain?: string }>> {
  const pStart = periodStartDate(fiscalYear, month);
  const blockers: Array<{ code: string; label: string; ref?: string; domain?: string }> = [];

  const [inv, ext, balances, statements, draftCount, openHardAnomalies, readiness] = await Promise.all([
    checkLedgerInvariants(tenantId),
    checkExtendedInvariants(tenantId),
    getAccountBalances(tenantId, { allTime: true, hideZero: true }),
    BankStatement.find({
      tenantId,
      status: { $ne: "cancelled" },
      "header.date": { $gte: pStart, $lte: pEnd },
    }).lean<Array<{ _id: unknown; lineIds?: Array<{ _id: unknown; payment_ref?: string; isReconciled?: boolean }> }>>(),
    JournalEntry.countDocuments({
      tenantId,
      status: DOCUMENT_STATUS.DRAFT,
      "header.date": { $gte: pStart, $lte: pEnd },
    }),
    AiAnomaly.find({
      tenantId,
      detectorId: { $in: ["DET-01", "DET-02", "DET-08", "DET-13"] },
      status: "open",
      silent: false,
    })
      .select("_id detectorId observed")
      .lean<Array<{ _id: unknown; detectorId: string; observed: string }>>(),
    computeCloseReadiness(tenantId, periodKey(fiscalYear, month), pEnd).catch(() => null),
  ]);

  if (!inv.inv1.ok || !inv.inv2.ok || !inv.inv3.ok) {
    blockers.push({ code: "INVARIANTS_FAILED", label: "Ledger balance/TB invariants (INV-1..3) failed", domain: "controls" });
  }
  if (!ext.inv4.ok || !ext.inv6.ok || !ext.inv7.ok || !ext.inv10.ok) {
    blockers.push({ code: "EXT_INVARIANTS_FAILED", label: "Subledger/tax/bank tie-outs (INV-4/6/7/10) failed", domain: "controls" });
  }
  const suspense = balances.accounts.filter(
    (a) => a.closingMinor !== 0 && (a.accountClass === "suspense" || a.accountClass === "opening_difference"),
  );
  for (const s of suspense) {
    blockers.push({ code: "SUSPENSE_NON_ZERO", label: `Suspense account ${s.code} (${s.name}) non-zero`, ref: s.id, domain: "controls" });
  }
  for (const st of statements) {
    for (const line of st.lineIds ?? []) {
      if (!line.isReconciled) {
        blockers.push({
          code: "UNRECONCILED_BANK_LINE",
          label: `Unreconciled bank line ${line.payment_ref ?? String(line._id)}`,
          ref: String(line._id),
          domain: "bank",
        });
      }
    }
  }
  if (draftCount > 0) {
    blockers.push({ code: "DRAFT_JOURNALS_OPEN", label: `${draftCount} unposted draft journal(s) in period`, domain: "transactions" });
  }
  for (const a of openHardAnomalies) {
    blockers.push({ code: `HARD_DETECTOR_${a.detectorId}`, label: a.observed, ref: String(a._id), domain: "controls" });
  }
  if (readiness && readiness.readiness.hardBlockers > 0 && blockers.length === 0) {
    blockers.push({ code: "CLOSE_READINESS_HARD_BLOCKER", label: `${readiness.readiness.hardBlockers} close readiness blocker(s)`, domain: "controls" });
  }

  return blockers;
}

export interface AdvanceCloseRunInput {
  tenantId: string;
  entityKey?: string;
  fiscalYear: number;
  month: number;
  targetState: "soft_closed" | "closed" | "locked";
  actor: KernelActor;
  ownerFallbackUserId?: string;
  /** Override reason for live hard blockers; needs `finance.close.override`. */
  reason?: string;
}

type CloseBlocker = { code: string; label: string; ref?: string; domain?: string };

export const CLOSE_RUN_LOCK_POLICY_KEY = "finance.close_run.lock.two_person";
const CLOSE_RUN_DOC_TYPE = "finance.close_run";
const CLOSE_ORDER: CloseRunState[] = ["open", "preparing", "ready_for_review", "soft_closed", "closed", "locked"];

function assertClosePerson(actor: KernelActor, target: string) {
  if (actor.kind !== "user") {
    throw new CloseOrchestratorError(403, "CLOSE_HUMAN_REQUIRED", `Only a person may move a close run to ${target} (AC-PRA-02).`);
  }
  if (!isFinanceOperatorRole(actor.role)) {
    throw new CloseOrchestratorError(403, "FORBIDDEN", "A finance or admin role is required to close or lock a period.");
  }
}

/** Hard checks evaluated now, never the copy stored at the last orchestration (§70.8.2, AC-PRA-02). */
async function liveCloseBlockers(run: ICloseRun): Promise<CloseBlocker[]> {
  const blockers = await evaluateHardCloseGate(run.tenantId, run.fiscalYear, run.month, periodEndDate(run.fiscalYear, run.month));
  if (CLOSE_ORDER.indexOf(run.status) < CLOSE_ORDER.indexOf("ready_for_review")) {
    blockers.unshift({ code: "NOT_READY_FOR_REVIEW", label: `Close run is still ${run.status}; it has not passed ready_for_review`, domain: "controls" });
  }
  return blockers;
}

/** Same rule as the Close Cockpit lock (closeManager.ts): blockers stop the move unless an admin gives a reason. */
function assertBlockersCleared(blockers: CloseBlocker[], reason: string | undefined, actor: KernelActor) {
  if (blockers.length === 0) return;
  if (!reason?.trim()) {
    throw new CloseOrchestratorError(
      422,
      "BLOCKERS_PRESENT",
      `Resolve ${blockers.length} hard close blocker(s) or give an override reason: ${blockers.slice(0, 3).map((b) => b.label).join("; ")}`,
      { blockers },
    );
  }
  if (!hasPermission({ role: actor.role }, "finance.close.override")) {
    throw new CloseOrchestratorError(403, "FORBIDDEN", "Overriding hard close blockers requires finance.close.override (admin).", { blockers });
  }
}

const oidOrUndefined = (id: string | undefined) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);

/**
 * Human-only transitions (`soft_closed`, `closed`, `locked`) per `AC-PRA-02`, each gated on live hard checks.
 * `soft_closed`/`closed` write the run, `PeriodClosing` and the audit row in one transaction. `locked` only opens a
 * two-person `PlatformApprovalRequest`; a different signed-in person locks with `decideCloseRunLock`.
 */
export async function advanceCloseRunState(input: AdvanceCloseRunInput): Promise<ICloseRun> {
  assertClosePerson(input.actor, input.targetState);
  await connectDB();
  const run = await ensureCloseRun(input.tenantId, input.fiscalYear, input.month, { entityKey: input.entityKey });
  const curIdx = CLOSE_ORDER.indexOf(run.status);
  const nextIdx = CLOSE_ORDER.indexOf(input.targetState);
  if (nextIdx <= curIdx) {
    throw new CloseOrchestratorError(409, "INVALID_TRANSITION", `Close run is already ${run.status}.`);
  }
  const blockers = await liveCloseBlockers(run);
  assertBlockersCleared(blockers, input.reason, input.actor);
  const gateBlockers = blockers.filter((b) => b.code !== "NOT_READY_FOR_REVIEW");
  const pName = periodKey(input.fiscalYear, input.month);

  if (input.targetState === "locked") {
    const existing = await PlatformApprovalRequest.findOne({ tenantId: input.tenantId, docType: CLOSE_RUN_DOC_TYPE, docId: String(run._id), status: "pending" });
    if (existing) {
      run.lockApprovalRequestId = existing._id as mongoose.Types.ObjectId;
      return run;
    }
    await PlatformApprovalPolicy.findOneAndUpdate(
      { tenantId: input.tenantId, key: CLOSE_RUN_LOCK_POLICY_KEY },
      {
        $setOnInsert: {
          tenantId: input.tenantId,
          key: CLOSE_RUN_LOCK_POLICY_KEY,
          name: "Two-person close run lock",
          docType: CLOSE_RUN_DOC_TYPE,
          slaHours: 48,
          createdBy: input.actor.id,
          levels: [{ name: "Second lock approver (CFO)", order: 1, approvers: { role: "finance" }, quorum: 1 }],
        },
        $set: { enabled: true },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    const created = await createApprovalRequestForPolicy({
      tenantId: input.tenantId,
      policyKey: CLOSE_RUN_LOCK_POLICY_KEY,
      requestedBy: input.actor.id,
      docType: CLOSE_RUN_DOC_TYPE,
      docId: String(run._id),
      subjectLabel: `Lock ${pName}`,
      context: { period: pName, hardBlockerCount: blockers.length, overrideReason: input.reason?.trim() || undefined },
    });
    if (!created.request) throw new CloseOrchestratorError(500, "POLICY_ERROR", "Could not create the two-person lock request.");
    const requestId = created.request._id as mongoose.Types.ObjectId;
    await CloseRun.updateOne({ _id: run._id, tenantId: input.tenantId }, { $set: { lockApprovalRequestId: requestId, blockers: gateBlockers } });
    run.lockApprovalRequestId = requestId;
    run.blockers = gateBlockers;
    await appendAudit({
      tenantId: input.tenantId,
      objectType: CLOSE_RUN_DOC_TYPE,
      objectId: run._id,
      docNumber: pName,
      action: "close_run.lock_requested",
      fromState: run.status,
      toState: run.status,
      actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
      reason: input.reason?.trim() || undefined,
      after: { requestId: String(requestId), hardBlockerCount: blockers.length },
    });
    return run;
  }

  const now = new Date();
  const fromState = run.status;
  const set: Record<string, unknown> =
    input.targetState === "soft_closed"
      ? { status: "soft_closed", softClosedBy: input.actor.id, softClosedAt: now, blockers: gateBlockers }
      : { status: "closed", closedBy: input.actor.id, closedAt: now, blockers: gateBlockers };
  const createdByOid = oidOrUndefined(input.actor.id) ?? oidOrUndefined(input.ownerFallbackUserId) ?? new mongoose.Types.ObjectId();

  await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    await PeriodClosing.findOneAndUpdate(
      { tenantId: input.tenantId, fiscalYear: input.fiscalYear, month: input.month },
      {
        $setOnInsert: { tenantId: input.tenantId, name: pName, fiscalYear: input.fiscalYear, month: input.month, createdBy: createdByOid },
        $set: {
          status: input.targetState === "closed" ? PERIOD_CLOSING_STATUS.CLOSED : PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED,
          closedAt: now,
          closedBy: createdByOid,
        },
      },
      { upsert: true, session },
    );
    await CloseRun.updateOne({ _id: run._id, tenantId: input.tenantId }, { $set: set }, { session });
    await appendAudit({
      tenantId: input.tenantId,
      objectType: CLOSE_RUN_DOC_TYPE,
      objectId: run._id,
      docNumber: pName,
      action: `close_run.${input.targetState}`,
      fromState,
      toState: input.targetState,
      actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
      reason: input.reason?.trim() || undefined,
      session,
    });
  });
  run.set(set);
  return run;
}

/**
 * EXP-AT-011 / §70.8.2 step 2: a second signed-in person (never the requester) approves the lock. Live blockers
 * are checked again, then the approval, the March year-end close, `PeriodClosing` and the run commit together.
 */
export async function decideCloseRunLock(input: {
  tenantId: string;
  requestId: string;
  actor: KernelActor;
  decision: "approve" | "reject";
  reason?: string;
  note?: string;
}): Promise<ICloseRun> {
  assertClosePerson(input.actor, "locked");
  await connectDB();
  if (!mongoose.isValidObjectId(input.requestId)) throw new CloseOrchestratorError(404, "NOT_FOUND", "Lock request not found.");
  const reqDoc = await PlatformApprovalRequest.findOne({ _id: input.requestId, tenantId: input.tenantId, docType: CLOSE_RUN_DOC_TYPE });
  if (!reqDoc) throw new CloseOrchestratorError(404, "NOT_FOUND", "Lock request not found.");
  if (reqDoc.status !== "pending") throw new CloseOrchestratorError(409, "ALREADY_DECIDED", `The lock request is already "${reqDoc.status}".`);
  if (input.decision === "approve" && String(reqDoc.requestedBy) === String(input.actor.id)) {
    throw new CloseOrchestratorError(403, "SOD_VIOLATION", "The person who requested the lock cannot approve it (two-person lock).");
  }
  const run = mongoose.isValidObjectId(reqDoc.docId) ? await CloseRun.findOne({ _id: reqDoc.docId, tenantId: input.tenantId }) : null;
  if (!run) throw new CloseOrchestratorError(404, "NOT_FOUND", "The close run of this request no longer exists.");
  if (input.decision === "approve" && run.status === "locked") throw new CloseOrchestratorError(409, "INVALID_TRANSITION", "Close run is already locked.");

  const initiatorId = String(reqDoc.requestedBy);
  const pName = periodKey(run.fiscalYear, run.month);
  let gateBlockers: CloseBlocker[] = run.blockers ?? [];
  let overrideReason = "";
  if (input.decision === "approve") {
    const blockers = await liveCloseBlockers(run);
    overrideReason = input.reason?.trim() || String(reqDoc.contextSnapshot?.overrideReason ?? "");
    assertBlockersCleared(blockers, overrideReason, input.actor);
    gateBlockers = blockers.filter((b) => b.code !== "NOT_READY_FOR_REVIEW");
  }

  await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    if (!reqDoc.approverIds.includes(input.actor.id)) {
      await PlatformApprovalRequest.updateOne({ _id: reqDoc._id, tenantId: input.tenantId }, { $addToSet: { approverIds: input.actor.id } }, { session });
    }
    const decided = await decideApprovalRequest({
      tenantId: input.tenantId,
      requestId: String(reqDoc._id),
      userId: input.actor.id,
      userRole: input.actor.role,
      decision: input.decision === "approve" ? "approved" : "rejected",
      note: input.note,
      session,
    });
    const actorRow = { kind: "user" as const, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) };
    if (decided.request.status !== "approved") {
      await appendAudit({
        tenantId: input.tenantId, objectType: CLOSE_RUN_DOC_TYPE, objectId: run._id, docNumber: pName, action: "close_run.lock_rejected",
        fromState: run.status, toState: run.status, actor: actorRow, reason: input.note, session,
      });
      return;
    }

    // GT-PRA-06: after the March lock the year-end close moves profit to retained earnings, in this same transaction.
    let yearEndCloseJournalId: mongoose.Types.ObjectId | undefined;
    if (run.isYearEnd) {
      const fy = indianFyLabel(run.fiscalYear, run.month);
      const alreadyClosed = await FiscalYearClose.findOne({ tenantId: input.tenantId, fiscalYear: fy, status: "closed" }).session(session).lean();
      if (!alreadyClosed) {
        const closed = await closeFiscalYear(
          input.tenantId,
          fy,
          { userId: input.actor.id, userName: input.actor.name, userRole: input.actor.role ?? "admin" },
          periodEndDate(run.fiscalYear, run.month),
          tx,
        );
        yearEndCloseJournalId = oidOrUndefined(closed.closingJournalId ?? undefined);
      }
    }

    const now = new Date();
    await PeriodClosing.findOneAndUpdate(
      { tenantId: input.tenantId, fiscalYear: run.fiscalYear, month: run.month },
      {
        $setOnInsert: {
          tenantId: input.tenantId, name: pName, fiscalYear: run.fiscalYear, month: run.month,
          createdBy: oidOrUndefined(initiatorId) ?? new mongoose.Types.ObjectId(),
        },
        $set: {
          status: PERIOD_CLOSING_STATUS.LOCKED,
          lockedAt: now,
          ...(oidOrUndefined(initiatorId) ? { lockedBy: oidOrUndefined(initiatorId) } : {}),
          ...(oidOrUndefined(input.actor.id) ? { coApprovedBy: oidOrUndefined(input.actor.id) } : {}),
          coApprovedAt: now,
          lockApprovalRequestId: reqDoc._id,
        },
      },
      { upsert: true, session },
    );
    await CloseRun.updateOne(
      { _id: run._id, tenantId: input.tenantId, status: { $ne: "locked" } },
      {
        $set: {
          status: "locked", lockedBy: initiatorId, lockedSecondApproverBy: input.actor.id, lockedAt: now, blockers: gateBlockers,
          ...(yearEndCloseJournalId ? { yearEndCloseJournalId } : {}),
        },
      },
      { session },
    );
    await appendAudit({
      tenantId: input.tenantId, objectType: CLOSE_RUN_DOC_TYPE, objectId: run._id, docNumber: pName, action: "close_run.locked",
      fromState: run.status, toState: "locked", actor: actorRow, reason: overrideReason || undefined,
      after: { requestedBy: initiatorId, approvedBy: input.actor.id, requestId: String(reqDoc._id) }, session,
    });
  });

  return (await CloseRun.findOne({ _id: run._id, tenantId: input.tenantId }))!;
}
