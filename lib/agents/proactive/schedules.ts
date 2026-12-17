import connectDB from "@/lib/db";
import AgentSchedule, { type IAgentSchedule } from "@/models/ai/AgentSchedule";
import Organization from "@/models/admin/Organization";
import { raiseAttention } from "@/lib/agents/proposals";
import { appendAudit } from "@/lib/audit/chain";
import { isKilled } from "./killSwitches";
import { runProactiveDetectors } from "./detectors";
import { generateIndiaComplianceCalendar } from "./complianceCalendar";
import { closeHorizonStart, ensureCloseRun, isCloseHorizonReached, orchestrateCloseRun } from "./closeOrchestrator";
import AiSchedule from "@/models/ai/AiSchedule";
import { runBooksHealthMonitor } from "@/lib/platform/monitoring";

/**
 * PRA-01 (PRD §70.8.1): Tenant timezone-aware proactive `agent_schedules` dispatcher.
 * Missed runs retry once and then raise a Today attention item + audit event.
 */

export interface TenantTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sun..6=Sat
}

export function localPartsInTimezone(date: Date, timeZone: string): TenantTimeParts {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      weekday: "short",
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour) % 24,
      minute: Number(parts.minute),
      weekday: wdMap[parts.weekday] ?? 0,
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      weekday: date.getUTCDay(),
    };
  }
}

function matchCronField(expr: string, val: number): boolean {
  if (expr === "*") return true;
  if (expr.startsWith("*/")) {
    const step = Number(expr.slice(2));
    return Number.isFinite(step) && step > 0 && val % step === 0;
  }
  return expr.split(",").some((part) => Number(part.trim()) === val);
}

/** Computes the next matching instant in `timeZone` after `after` (searches up to 48 hours at 1-min resolution, else falls back +24h). */
export function computeNextRunAt(cronExpr: string, timeZone: string, after = new Date()): Date {
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) return new Date(after.getTime() + 60 * 60_000);
  const [minE, hrE, domE, monE, dowE] = fields;

  // Step 1-minute increments for up to 36h (covering hourly/every-30m/daily tz schedules deterministically)
  const baseMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 36 * 60; i++) {
    const candidate = new Date(baseMs + i * 60_000);
    const p = localPartsInTimezone(candidate, timeZone);
    if (
      matchCronField(minE, p.minute) &&
      matchCronField(hrE, p.hour) &&
      matchCronField(domE, p.day) &&
      matchCronField(monE, p.month) &&
      matchCronField(dowE, p.weekday)
    ) {
      return candidate;
    }
  }
  return new Date(after.getTime() + 24 * 60 * 60_000);
}

export const DEFAULT_AGENT_SCHEDULES: Array<{ jobKey: string; agentId: string; label: string; cronExpr: string }> = [
  { jobKey: "detectors-hourly", agentId: "books-health", label: "Hourly proactive detector sweep (DET-01..13)", cronExpr: "0 * * * *" },
  { jobKey: "books-health-hourly", agentId: "books-health", label: "Hourly books health invariants", cronExpr: "15 * * * *" },
  { jobKey: "recurring-journals-daily", agentId: "expense-agent", label: "Daily recurring journals & amortisation at 06:00", cronExpr: "0 6 * * *" },
  { jobKey: "close-orchestrator-daily", agentId: "close-manager", label: "Daily month-end / year-end close horizon check", cronExpr: "0 7 * * *" },
  { jobKey: "compliance-calendar-daily", agentId: "tax-agent", label: "Daily statutory compliance due-date refresh", cronExpr: "0 8 * * *" },
];

export async function seedDefaultAgentSchedules(tenantId: string, now = new Date()): Promise<IAgentSchedule[]> {
  await connectDB();
  const org = await Organization.findById(tenantId).select("settings.timezone").lean<{ settings?: { timezone?: string } } | null>();
  const tz = org?.settings?.timezone || "Asia/Kolkata";
  const created: IAgentSchedule[] = [];
  for (const def of DEFAULT_AGENT_SCHEDULES) {
    const doc = await AgentSchedule.findOneAndUpdate(
      { tenantId, jobKey: def.jobKey },
      {
        $setOnInsert: {
          tenantId,
          jobKey: def.jobKey,
          agentId: def.agentId,
          label: def.label,
          cronExpr: def.cronExpr,
          timezone: tz,
          enabled: true,
          status: "active",
          nextRunAt: computeNextRunAt(def.cronExpr, tz, now),
          retryCount: 0,
          maxRetries: 1,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    created.push(doc);
  }
  return created;
}

export type ScheduleExecutorHook = (sched: IAgentSchedule, asOf: Date) => Promise<Record<string, unknown>>;

async function defaultExecuteSchedule(sched: IAgentSchedule, asOf: Date): Promise<Record<string, unknown>> {
  const { tenantId, jobKey } = sched;
  if (jobKey === "detectors-hourly") {
    const r = await runProactiveDetectors(tenantId, { asOf });
    return { findings: r.findings.length, visible: r.visibleCount };
  }
  if (jobKey === "books-health-hourly") {
    return runBooksHealthMonitor({ tenantIds: [tenantId] });
  }
  if (jobKey === "recurring-journals-daily") {
    const dueCount = await AiSchedule.countDocuments({
      tenantId,
      status: "approved",
      nextRunDate: { $lte: asOf },
    });
    return { dueApprovedSchedules: dueCount };
  }
  if (jobKey === "compliance-calendar-daily") {
    const from = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), 1));
    const to = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() + 2, 0));
    const rows = await generateIndiaComplianceCalendar(tenantId, from, to);
    return { generated: rows.length };
  }
  if (jobKey === "close-orchestrator-daily") {
    const p = localPartsInTimezone(asOf, sched.timezone || "Asia/Kolkata");
    const horizons = [
      { year: p.year, month: p.month },
      { year: p.month === 1 ? p.year - 1 : p.year, month: p.month === 1 ? 12 : p.month - 1 },
    ];
    let orchestrated = 0;
    for (const h of horizons) {
      if (isCloseHorizonReached(h.year, h.month, asOf) || asOf > closeHorizonStart(h.year, h.month)) {
        await ensureCloseRun(tenantId, h.year, h.month, { asOf });
        await orchestrateCloseRun(tenantId, h.year, h.month, { asOf });
        orchestrated += 1;
      }
    }
    return { orchestrated };
  }
  return { noop: true };
}

export interface DispatchSchedulesOptions {
  tenantId?: string;
  asOf?: Date;
  executor?: ScheduleExecutorHook;
}

/**
 * Runs all due `agent_schedules`. Failed jobs schedule one immediate retry (`maxRetries = 1`),
 * and on second consecutive failure raise a `Today` missed-run alert + audit entry.
 */
export async function dispatchDueAgentSchedules(options: DispatchSchedulesOptions = {}): Promise<{
  checked: number;
  executed: number;
  skippedKillSwitch: number;
  retried: number;
  alerted: number;
}> {
  await connectDB();
  const now = options.asOf ?? new Date();
  const filter: Record<string, unknown> = {
    enabled: true,
    nextRunAt: { $lte: now },
  };
  if (options.tenantId) filter.tenantId = options.tenantId;

  const due = await AgentSchedule.find(filter).sort({ nextRunAt: 1 });
  const runJob = options.executor ?? defaultExecuteSchedule;
  let executed = 0;
  let skippedKillSwitch = 0;
  let retried = 0;
  let alerted = 0;

  for (const sched of due) {
    const kill = await isKilled(sched.tenantId, { agentId: sched.agentId });
    if (kill.killed) {
      skippedKillSwitch += 1;
      sched.lastResult = { skipped: true, reason: kill.reason, scope: kill.scope };
      sched.nextRunAt = computeNextRunAt(sched.cronExpr, sched.timezone, now);
      await sched.save();
      await appendAudit({
        tenantId: sched.tenantId,
        objectType: "agent_schedule",
        objectId: sched._id,
        docNumber: sched.jobKey,
        action: "schedule.skipped_kill_switch",
        fromState: sched.status,
        toState: sched.status,
        actor: { kind: "system", id: "proactive-dispatcher", name: "Proactive Dispatcher" },
        reason: kill.reason,
      }).catch(() => undefined);
      continue;
    }

    try {
      const result = await runJob(sched, now);
      sched.status = "active";
      sched.lastRunAt = now;
      sched.nextRunAt = computeNextRunAt(sched.cronExpr, sched.timezone, now);
      sched.retryCount = 0;
      sched.lastError = undefined;
      sched.lastResult = result;
      await sched.save();
      executed += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sched.lastError = msg;
      if (sched.retryCount < sched.maxRetries) {
        sched.retryCount += 1;
        sched.status = "active";
        // Retry on immediate next dispatcher tick
        sched.nextRunAt = now;
        await sched.save();
        retried += 1;
      } else {
        sched.status = "error";
        sched.nextRunAt = computeNextRunAt(sched.cronExpr, sched.timezone, now);
        sched.missedAlertSentAt = now;
        await sched.save();
        await raiseAttention({
          tenantId: sched.tenantId,
          agentId: "books-health",
          kind: "exception",
          dedupeKey: `schedule-missed:${sched.jobKey}`,
          title: `Scheduled agent job missed: ${sched.jobKey}`,
          why: `Failed after retry in timezone ${sched.timezone}: ${msg}`,
          subject: { type: "agent_schedule", id: String(sched._id), label: sched.jobKey },
          severity: "critical",
        });
        alerted += 1;
      }
    }
  }

  return { checked: due.length, executed, skippedKillSwitch, retried, alerted };
}
