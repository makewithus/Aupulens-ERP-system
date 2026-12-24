import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import CrmLead from "@/models/crm/Lead";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmContract from "@/models/crm/Contract";
import CrmTask from "@/models/crm/Task";
import CrmActivity from "@/models/crm/Activity";
import CrmCase from "@/models/crm/Case";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import AiSchedule, { AI_SCHEDULE_STATUS } from "@/models/ai/AiSchedule";
import { triggerAutomation } from "@/lib/crm/automationEngine";
import { sendCaseNotification } from "@/lib/crm/caseNotifications";
import { evaluateInvoiceReminders, evaluateBillReminders } from "@/lib/sales/reminderEngine";
import { runSubscriptionBilling } from "@/lib/sales/subscriptionBillingRunner";
import { processDunningRetries } from "@/lib/sales/dunningEngine";
import { generateBusinessHealthSummary } from "@/lib/ai/businessHealth";
import { bootstrapAiRuntime } from "@/lib/aiRuntime/bootstrap";
import { emitEvent, sweepPendingEvents } from "@/lib/aiRuntime/runtime/eventBus";
import { listWorkflows } from "@/lib/aiRuntime/runtime/registry";
import { computeAndPersistTenantMetrics } from "@/lib/aiRuntime/metrics/computeMetrics";
import { checkDrift } from "@/lib/aiRuntime/metrics/drift";
import { rollupAiUsageForDay } from "@/lib/platform/ai/rollup";
import { runRetentionSweep } from "@/lib/platform/audit/retention";
import AdminAccessRequest from "@/models/platform/AdminAccessRequest";
import { ADMIN_ACCESS_REQUEST_STATUS } from "@/lib/constants/statuses";
import { checkAiCostSpike } from "@/lib/platform/alerts/conditions";
import MigrationBatch from "@/models/admin/MigrationBatch";
import { processMigrationWorker } from "@/lib/migration/worker";
import { runScheduledBillingOperations } from "@/lib/platform/billing/scheduledWorker";
import { runLedgerReconcileJob } from "@/jobs/ledgerReconcile";
import { runConnectWorker } from "@/lib/connect/worker";
import { runMigrationWorker } from "@/lib/migration/v2/worker";
import { runExportJobs } from "@/lib/export/jobs";
import { runGapFill } from "@/lib/connect/poll";
import { runConnectRecon } from "@/lib/connect/recon";
import { runEventsRelay } from "@/lib/events/relay";

export interface JobDefinition {
  jobId: string;
  description: string;
  owner: string;
  /** Matches the ORIGINAL vercel.json schedule this job had before the
   *  2026-09-05 deregistration (docs/admin/CRON_INCIDENT.md) — kept
   *  identical so restoring real Vercel Cron later (a plan upgrade) is a
   *  pure vercel.json change, nothing here needs to move. */
  scheduleLabel: string;
  intervalMinutes: number;
  handler: () => Promise<Record<string, unknown>>;
}

/**
 * Phase 10 Part 0.3: every job that used to run on a Vercel Cron schedule
 * this project's Vercel plan no longer supports (docs/admin/CRON_INCIDENT.md
 * Part 0.1 — the removal was deliberate, plan-driven, and correct). Each
 * handler below calls the SAME real library function its original cron
 * route already called — this registry does not re-implement any job's
 * logic, it only gives all twelve a place to be scheduled from without
 * Vercel Cron. The original routes (app/api/cron/**) are untouched and
 * still work if called directly (Hard Rule 1 — additive only).
 */
export const JOB_REGISTRY: JobDefinition[] = [
  {
    jobId: "crm-automations",
    description: "Process CRM time-based automation triggers (cold leads, stuck deals).",
    owner: "crm",
    scheduleLabel: "daily at 03:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const results: string[] = [];
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const coldLeads = await CrmLead.find({
        status: { $in: ["New", "Attempting Contact"] },
        $or: [{ last_contact_date: { $lte: sevenDaysAgo } }, { last_contact_date: null }],
      }).lean();
      for (const lead of coldLeads) {
        await triggerAutomation(lead.tenantId, "no_activity", "Lead", String(lead._id), lead);
        results.push(`Triggered no_activity for Lead ${lead._id}`);
      }
      const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const stuckOpps = await CrmOpportunity.find({
        stage: "Negotiation",
        stage_entered_at: { $lte: fourteenDaysAgo },
      }).lean();
      for (const opp of stuckOpps) {
        await triggerAutomation(opp.tenantId, "no_activity", "Opportunity", String(opp._id), opp);
        results.push(`Triggered no_activity for Opportunity ${opp._id}`);
      }
      return { executed: results };
    },
  },
  {
    jobId: "crm-contract-check",
    description: "Create renewal tasks for contracts expiring in 90/60/30/7 days.",
    owner: "crm",
    scheduleLabel: "daily at 04:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const now = new Date();
      const intervals = [90, 60, 30, 7];
      let tasksCreated = 0;
      for (const days of intervals) {
        const targetStart = new Date(now);
        targetStart.setDate(targetStart.getDate() + days);
        targetStart.setHours(0, 0, 0, 0);
        const targetEnd = new Date(targetStart);
        targetEnd.setHours(23, 59, 59, 999);
        const expiringContracts = await CrmContract.find({
          end_date: { $gte: targetStart, $lte: targetEnd },
          status: { $in: ["Active", "Expiring Soon"] },
          renewal_status: { $in: ["Not Started"] },
        });
        for (const contract of expiringContracts) {
          if (days <= 30 && contract.status === "Active") {
            contract.status = "Expiring Soon";
            await contract.save();
          }
          await CrmTask.create({
            tenantId: contract.tenantId,
            title: `Contract Expiring in ${days} Days: ${contract.contract_number}`,
            category: "Renew Contract",
            due_date: targetStart,
            assigned_to_id: contract.owner_id,
            linked_account_id: contract.account_id,
            linked_contract_id: contract._id,
            status: "Pending",
            priority: days <= 30 ? "High" : "Medium",
            createdBy: contract.createdBy,
          });
          await CrmActivity.create({
            tenantId: contract.tenantId,
            type: "Note",
            subject: `Automated Reminder: ${days} days until contract expiry.`,
            linked_account_id: contract.account_id,
            linked_contract_id: contract._id,
            performed_by_id: contract.owner_id,
            createdBy: contract.createdBy,
          });
          tasksCreated++;
        }
      }
      return { tasksCreated };
    },
  },
  {
    jobId: "crm-sla-check",
    description: "Escalate CRM cases that breached their SLA target.",
    owner: "crm",
    scheduleLabel: "hourly",
    intervalMinutes: 60,
    handler: async () => {
      await connectDB();
      const breachedCases = await CrmCase.find({
        sla_target_at: { $lt: new Date() },
        sla_breached: false,
        status: { $nin: ["Resolved", "Closed"] },
      });
      const updates: Promise<unknown>[] = [];
      for (const c of breachedCases) {
        c.sla_breached = true;
        const oldLevel = c.escalation_level || 0;
        c.escalation_level = Math.min(oldLevel + 1, 4);
        if (!c.escalation_history) c.escalation_history = [];
        c.escalation_history.push({
          level: c.escalation_level,
          previous_level: oldLevel,
          trigger: "SLA Breach Cron",
          user_id: c.createdBy,
          timestamp: new Date(),
        });
        await c.save();
        sendCaseNotification(c.tenantId, "Breached", c, c.createdBy.toString()).catch(() => {});
        updates.push(
          CrmActivity.create({
            tenantId: c.tenantId,
            type: "Note",
            subject: "SLA Breached & Escalated",
            description: `Case escalated to level ${c.escalation_level} due to SLA breach.`,
            linked_case_id: c._id,
            createdBy: c.createdBy,
            performed_by_id: c.createdBy,
          }),
        );
        updates.push(
          CrmAuditLog.create({
            tenantId: c.tenantId,
            user_id: c.createdBy,
            action: "updated",
            record_type: "Case",
            record_id: c._id,
            field_name: "sla_breached",
            new_value: "true",
            timestamp: new Date(),
          }),
        );
      }
      await Promise.all(updates);
      return { count: breachedCases.length };
    },
  },
  {
    jobId: "sales-reminders-evaluation",
    description: "Evaluate and send invoice/bill payment reminders for every tenant.",
    owner: "sales",
    scheduleLabel: "daily at 05:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const startTime = Date.now();
      await connectDB();
      const orgs = await Organization.find({}, "subdomain").lean();
      const results: Array<{ tenantId: string; invoices: unknown; bills: unknown }> = [];
      for (const org of orgs) {
        if (Date.now() - startTime > 200000) break; // 3.3 mins
        const tenantId = (org as { subdomain: string }).subdomain;
        const invoices = await evaluateInvoiceReminders(tenantId);
        const bills = await evaluateBillReminders(tenantId);
        results.push({ tenantId, invoices, bills });
      }
      return { results };
    },
  },
  {
    jobId: "sales-subscriptions-billing",
    description: "Run due subscription billing cycles and dunning retries for every tenant.",
    owner: "sales",
    scheduleLabel: "daily at 06:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const startTime = Date.now();
      await connectDB();
      const orgs = await Organization.find({}, "subdomain").lean();
      const results: Array<{ tenantId: string; billing: unknown; dunning: unknown }> = [];
      for (const org of orgs) {
        if (Date.now() - startTime > 200000) break; // 3.3 mins
        const tenantId = (org as { subdomain: string }).subdomain;
        const billing = await runSubscriptionBilling(tenantId);
        const dunning = await processDunningRetries(tenantId);
        results.push({ tenantId, billing, dunning });
      }
      return { results };
    },
  },
  {
    jobId: "business-health",
    description: "Generate the per-tenant AI business-health summary.",
    owner: "ai",
    scheduleLabel: "daily at 07:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const startTime = Date.now();
      await connectDB();
      const orgs = await Organization.find({ isActive: true }, "subdomain").lean();
      const results = [];
      for (const org of orgs) {
        if (Date.now() - startTime > 200000) break; // 3.3 mins
        results.push(await generateBusinessHealthSummary((org as { subdomain: string }).subdomain));
      }
      return { results };
    },
  },
  {
    jobId: "ai-runtime-sweep",
    description: "Sweep pending AI-runtime events, emit hourly/period-horizon triggers, dispatch due schedules.",
    owner: "ai",
    scheduleLabel: "hourly",
    intervalMinutes: 60,
    handler: async () => {
      bootstrapAiRuntime();
      const result = await sweepPendingEvents();
      await connectDB();
      const orgs = await Organization.find({ isActive: true }, "subdomain").lean();
      const now = new Date();
      const hourKey = now.toISOString().substring(0, 13); // e.g., "2026-09-14T13"
      
      for (const org of orgs) {
        await emitEvent((org as { subdomain: string }).subdomain, "ai.sweep.hourly", {}, { dedupeKey: hourKey, dispatchInline: false });
      }
      const currentPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      const currentPeriodEnd = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59),
      ).toISOString();
      for (const org of orgs) {
        await emitEvent((org as { subdomain: string }).subdomain, "period.horizon.reached", {
          period: currentPeriod,
          periodEnd: currentPeriodEnd,
        }, { dedupeKey: hourKey, dispatchInline: false });
      }
      const dueSchedules = await AiSchedule.find({
        status: AI_SCHEDULE_STATUS.APPROVED,
        nextRunDate: { $lte: new Date() },
      })
        .select("_id tenantId")
        .lean();
      for (const schedule of dueSchedules) {
        await emitEvent(schedule.tenantId, "schedule.due", { scheduleId: String(schedule._id) }, { dispatchInline: false });
      }
      return { ...result, tenantsSwept: orgs.length, schedulesDue: dueSchedules.length };
    },
  },
  {
    jobId: "ai-metrics-snapshot",
    description: "Compute per-tenant AI workflow metrics and check for drift.",
    owner: "ai",
    scheduleLabel: "daily at 02:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const startTime = Date.now();
      bootstrapAiRuntime();
      await connectDB();
      const orgs = await Organization.find({ isActive: true }, "subdomain").lean();
      const workflowIds = listWorkflows().map((w) => w.id);
      let tenantsProcessed = 0;
      let driftFindings = 0;
      for (const org of orgs) {
        if (Date.now() - startTime > 200000) break; // 3.3 mins
        const tenantId = (org as { subdomain: string }).subdomain;
        await computeAndPersistTenantMetrics(tenantId);
        for (const workflowId of workflowIds) {
          const findings = await checkDrift(tenantId, workflowId);
          driftFindings += findings.length;
        }
        tenantsProcessed++;
      }
      return { tenantsProcessed, workflowsPerTenant: workflowIds.length, driftFindings };
    },
  },
  {
    jobId: "platform-ai-usage-rollup",
    description: "Roll up yesterday's AiUsageRecord/AiWorkflowRun documents into AiUsageDaily/Monthly.",
    owner: "platform",
    scheduleLabel: "daily at 01:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      return await rollupAiUsageForDay(yesterday);
    },
  },
  {
    jobId: "platform-retention-sweep",
    description: "Delete audit records past their configured retention period (self-audited).",
    owner: "platform",
    scheduleLabel: "daily at 02:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => await runRetentionSweep(),
  },
  {
    jobId: "platform-access-session-expiry",
    description: "Tidy the status field of expired organisation-access grants (reporting only — the live expiresAt check is the real boundary).",
    owner: "platform",
    scheduleLabel: "every 15 minutes",
    intervalMinutes: 15,
    handler: async () => {
      await connectDB();
      const result = await AdminAccessRequest.updateMany(
        { status: ADMIN_ACCESS_REQUEST_STATUS.APPROVED, expiresAt: { $lt: new Date() } },
        { $set: { status: ADMIN_ACCESS_REQUEST_STATUS.EXPIRED } },
      );
      return { expired: result.modifiedCount };
    },
  },
  {
    jobId: "platform-ai-cost-spike-check",
    description: "Compare today's platform-wide AI cost against the trailing average and alert on a spike.",
    owner: "platform",
    scheduleLabel: "daily at 00:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await checkAiCostSpike();
      return {};
    },
  },
  {
    jobId: "migration-worker-sweep",
    description: "Resume stalled migration batches",
    owner: "platform:sysadmin",
    scheduleLabel: "*/15 * * * *",
    intervalMinutes: 15,
    handler: async () => {
      // Find batches that are running or validating but haven't had a heartbeat in 5 minutes
      const stalledDate = new Date(Date.now() - 5 * 60 * 1000);
      const stalledBatches = await MigrationBatch.find({
        status: { $in: ["validating", "running"] },
        workerHeartbeat: { $lt: stalledDate }
      }).select("_id").lean();

      for (const b of stalledBatches) {
        // Trigger one chunk to resurrect it, then worker.ts startWorkerDaemon will chain it
        await processMigrationWorker(b._id.toString(), 500);
      }
      return { resumed: stalledBatches.length };
    },
  },
  {
    jobId: "platform-billing-scheduled-changes",
    description: "Apply matured SaaS plan downgrades and cancel past_due subscriptions whose grace period has expired.",
    owner: "platform:billing",
    scheduleLabel: "hourly",
    intervalMinutes: 60,
    handler: async () => {
      const result = await runScheduledBillingOperations(new Date());
      // Throw so the runner records an error run and raises the usual failure alert.
      if (result.errors.length > 0) throw new Error(result.errors.join("; "));
      return { ...result };
    },
  },
  {
    jobId: "ledger-reconcile",
    description: "Reconcile posted JournalEntry rows, journal_lines, and ledger_balances per tenant and alert on any discrepancy.",
    owner: "finance",
    scheduleLabel: "daily at 02:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      return runLedgerReconcileJob();
    },
  },
  {
    // MIG-10 interim (§65.8, D28): re-kicks stalled migration projects (direct uploads to stage, queued dry runs,
    // commit slices whose chain stopped). Every run is leased, so this never doubles the chained worker.
    jobId: "migration-worker",
    description: "Stage queued migration uploads, start queued dry runs and run commit slices of migration v2 projects.",
    owner: "migration",
    scheduleLabel: "every minute",
    intervalMinutes: 1,
    handler: async () => {
      return runMigrationWorker({ budgetMs: 50_000 });
    },
  },
  {
    // EXP-01 (§65.9, D30): builds queued exports and re-runs any whose runner died (leased, 3 attempts).
    jobId: "export-worker",
    description: "Build queued data exports (full tenant, accounting, Tally, QuickBooks packs) into encrypted storage.",
    owner: "migration",
    scheduleLabel: "every minute",
    intervalMinutes: 1,
    handler: async () => {
      return runExportJobs({ budgetMs: 50_000 });
    },
  },
  {
    // INT-03 interim (D19): cron + lease until Service Bus; each run drains due raw_events within its budget.
    jobId: "connect-worker",
    description: "Process received Connect raw events under a lease (normalize; posting with INT-04), retry with backoff, mark dead after 10 failures.",
    owner: "integrations",
    scheduleLabel: "every 5 minutes",
    intervalMinutes: 5,
    handler: async () => {
      return runConnectWorker({ budgetMs: 50_000 });
    },
  },
  {
    // INT-09: §64.8 gap fill; list() since each connection's sync cursor, missing objects become poll raw events.
    jobId: "connect-gap-fill",
    description: "List each non-paused Connect connection's provider objects since its sync cursor and store any missing ones as poll raw events.",
    owner: "integrations",
    scheduleLabel: "every 15 minutes",
    intervalMinutes: 15,
    handler: async () => {
      return runGapFill();
    },
  },
  {
    // INT-08: §64.7 reconciliations stored in recon_runs (payout closure, bank arrival, provider vs ledger for the previous IST day).
    jobId: "connect-recon",
    description: "Reconcile each Connect connection: payout closure, bank arrival and the provider-vs-ledger check for the previous IST day.",
    owner: "integrations",
    scheduleLabel: "daily (provider vs ledger for the previous IST day; meant for 02:00 IST)",
    intervalMinutes: 24 * 60,
    handler: async () => {
      return runConnectRecon();
    },
  },
  {
    // EVT-01 (D31): delivers business_events outbox rows under a lease; retries with backoff, dead-letters with an alert.
    jobId: "events-relay",
    description: "Deliver committed business events (outbox) to their handlers under a lease, retry with backoff, dead-letter with an alert.",
    owner: "platform",
    scheduleLabel: "every minute",
    intervalMinutes: 1,
    handler: async () => {
      const { ensureWorkflowRelayRegistered } = await import("@/lib/workflows/relayHandler");
      ensureWorkflowRelayRegistered();
      const { ensureSemanticIndexRegistered } = await import("@/lib/ai/semanticIndex");
      ensureSemanticIndexRegistered(); // PLT-11: re-embed a document on every event about it
      return runEventsRelay({ budgetMs: 50_000 });
    },
  },
  {
    // PLT-13: after an embed route change, builds vectors with the new model and switches only when complete.
    jobId: "llm-reembed",
    description: "Re-embed AI index vectors after an embed model route change; switch to the new model only once every vector is rebuilt.",
    owner: "ai",
    scheduleLabel: "every 15 minutes",
    intervalMinutes: 15,
    handler: async () => {
      await connectDB();
      const { runReembedJob } = await import("@/lib/llm/reembed");
      return runReembedJob({ budgetMs: 50_000 });
    },
  },
  {
    // PLT-14 (D42): repeated agent decisions (>= 20, no reversals) become proposed P5 rules for an admin to approve.
    jobId: "agent-rule-miner",
    description: "Propose deterministic P5 workflow rules from agent decisions repeated at least 20 times with no undo or rejection.",
    owner: "ai",
    scheduleLabel: "daily at 01:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const { mineRules } = await import("@/lib/agents/ruleMiner");
      const orgs = await Organization.find({ isActive: true }, "subdomain").lean();
      let proposed = 0;
      for (const org of orgs) proposed += (await mineRules((org as { subdomain: string }).subdomain)).proposed.length;
      return { tenants: orgs.length, proposed };
    },
  },
  {
    // QA-06 (D43): books health per tenant (INV-1..3, INV-5, outbox SLA, audit-chain tail) -> critical inbox items + telemetry.
    jobId: "books-health-monitor",
    description: "Check INV-1..3, INV-5, outbox SLA (>1 h stuck or dead-lettered) and the audit-chain tail per tenant; raise critical alerts.",
    owner: "platform",
    scheduleLabel: "hourly",
    intervalMinutes: 60,
    handler: async () => {
      const { runBooksHealthMonitor } = await import("@/lib/platform/monitoring");
      return runBooksHealthMonitor();
    },
  },
  {
    // SEC-01 (D43): full hash-chain verification of doc_audits per tenant.
    jobId: "audit-chain-verify",
    description: "Verify the whole doc_audits hash chain of every tenant and raise a critical alert on a changed or missing row.",
    owner: "platform",
    scheduleLabel: "daily at 01:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const { runAuditChainJob } = await import("@/lib/audit/chain");
      return runAuditChainJob();
    },
  },
  {
    // QA-05 (D43): replay yesterday's legacy postings through postEvent preview() and store per-account diffs.
    jobId: "shadow-diff",
    description: "Compare legacy posted journals of mapped flows with the rule engine's dry-run preview and store the differences in shadow_diffs.",
    owner: "finance",
    scheduleLabel: "daily at 02:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const { runShadowDiffJob } = await import("@/lib/accounting/shadowDiff");
      return runShadowDiffJob();
    },
  },
  {
    // Stage 6 (D45): advance approved durable AgentTask steps one step at a time within budget.
    jobId: "agent-task-runner",
    description: "Advance approved multi-step AgentTask workflows under MongoDB step/action budgets.",
    owner: "finance",
    scheduleLabel: "every 5 minutes",
    intervalMinutes: 5,
    handler: async () => {
      const { runDueAgentTasks } = await import("@/lib/agents/taskExecutor");
      return runDueAgentTasks();
    },
  },
  {
    // Stage 6 Batch 6B (S6-EXP-04): build and email daily ranked Finance digest when SMTP is configured.
    jobId: "daily-finance-digest",
    description: "Build daily morning brief digest (ranked by money at risk) and send email digest when SMTP is configured.",
    owner: "finance",
    scheduleLabel: "daily at 02:45 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      const { sendDailyFinanceDigest } = await import("@/lib/agents/digest");
      return sendDailyFinanceDigest();
    },
  },
  {
    // Stage 6 Batch 6E (EXP-AT-010): weekly reversal sampling auto-demotion guard.
    jobId: "weekly-reversal-sampling",
    description: "Sample weekly autonomous agent actions; auto-demote to checkpoint mode if reversal rate exceeds threshold.",
    owner: "finance",
    scheduleLabel: "weekly Sunday 03:00 UTC",
    intervalMinutes: 7 * 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({}).select("_id").lean<Array<{ _id: unknown }>>();
      const { evaluateWeeklyAgentSample } = await import("@/lib/agents/demotion");
      const demoted: string[] = [];
      for (const org of orgs) {
        const res = await evaluateWeeklyAgentSample(String(org._id));
        for (const id of res.demotedAgentIds) demoted.push(`${org._id}:${id}`);
      }
      return { tenantsChecked: orgs.length, demotedCount: demoted.length, demoted };
    },
  },
  {
    // PRA-01 (PRD §70.8.1): Dispatch due tenant timezone-aware agent_schedules (detectors, compliance, close).
    jobId: "proactive-agent-dispatcher",
    description: "Run due tenant-timezone proactive agent schedules with single-retry and missed-run alerts.",
    owner: "finance",
    scheduleLabel: "every 15 minutes",
    intervalMinutes: 15,
    handler: async () => {
      const { dispatchDueAgentSchedules } = await import("@/lib/agents/proactive/schedules");
      return dispatchDueAgentSchedules();
    },
  },
  {
    // INV-02 (Cross-module 06 p. 2, 7): Nightly stock_quants projection rebuild & INV-GL tie verification.
    jobId: "inventory-quant-rebuild",
    description: "Rebuild stock_quants from append-only stock_moves, valuation_layers, and active reservations.",
    owner: "inventory",
    scheduleLabel: "daily at 01:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.inventory.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { rebuildStockQuants } = await import("@/lib/inventory/valuation");
      let totalQuants = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await rebuildStockQuants(o.subdomain);
        totalQuants += r.rebuiltCount;
      }
      return { tenantsRebuilt: orgs.length, totalQuants };
    },
  },
  {
    // INV-09 (Cross-module 06 p. 6): Nightly Holt-Winters demand planner & slow-mover / cost-spike checks.
    jobId: "inventory-demand-planner",
    description: "Run Holt-Winters demand forecasts, replenishment proposals (< ₹50k auto), slow-mover and 3-sigma cost-spike detectors.",
    owner: "inventory",
    scheduleLabel: "daily at 02:15 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.inventory.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runDemandPlannerForTenant } = await import("@/lib/inventory/demandPlanner");
      let totalProposals = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await runDemandPlannerForTenant(o.subdomain);
        totalProposals += r.proposalsCreated;
      }
      return { tenantsScanned: orgs.length, totalProposals };
    },
  },
  {
    // PRC-07 (Cross-module 05 p. 5): Nightly buyer reorder/follow-up proposals + spend-auditor anomaly sweep.
    jobId: "procurement-agents-sweep",
    description: "Run buyer supplier selection/PO follow-ups and spend-auditor 7-day split-PO / maverick spend checks.",
    owner: "procurement",
    scheduleLabel: "daily at 02:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.procurement.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runBuyerAgentForTenant, runSpendAuditorForTenant } = await import("@/lib/purchase/procurementAgents");
      let totalProposals = 0;
      let totalAlerts = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const b = await runBuyerAgentForTenant(o.subdomain);
        const s = await runSpendAuditorForTenant(o.subdomain);
        totalProposals += b.poProposalsCreated + b.followupsCreated;
        totalAlerts += s.splitAlertsCreated + s.maverickAlertsCreated;
      }
      return { tenantsScanned: orgs.length, totalProposals, totalAlerts };
    },
  },
  {
    // SAL-05 (Cross-module 07 p. 4): Recognise due deferred revenue periods monthly onto revenue.
    jobId: "sales-revenue-recognition",
    description: "Recognise due deferred revenue schedule periods into sales revenue.",
    owner: "sales",
    scheduleLabel: "daily at 02:45 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.sales.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runRevenueRecognitionForTenant } = await import("@/lib/sales/subscriptions");
      let totalRecognised = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await runRevenueRecognitionForTenant(o.subdomain);
        totalRecognised += r.periodsRecognised;
      }
      return { tenantsScanned: orgs.length, totalRecognised };
    },
  },
  {
    // HR-09 (Cross-module 09 pp. 5-8): Run hr-ops (clean leave approvals + punch-gap alerts) & payroll-checker anomalies.
    jobId: "hr-agents-sweep",
    description: "Run hr-ops leave & punch-gap checks and payroll-checker variance/statutory flags on computed runs.",
    owner: "hr",
    scheduleLabel: "daily at 03:00 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.hr.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const Payroll = (await import("@/models/hr/Payroll")).default;
      const { runHrOpsSweepForTenant, runPayrollCheckerForRun } = await import("@/lib/hr/hrAgents");
      let leaveProposalsCreated = 0;
      let payrollFlagsRaised = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const ops = await runHrOpsSweepForTenant(o.subdomain);
        leaveProposalsCreated += ops.leaveProposalsCreated;
        const runs = await Payroll.find({
          tenantId: o.subdomain,
          kernelMode: true,
          status: { $in: ["computed", "approved"] },
        })
          .select("_id")
          .lean<Array<{ _id: unknown }>>();
        for (const r of runs) {
          const chk = await runPayrollCheckerForRun(o.subdomain, String(r._id));
          payrollFlagsRaised += chk.flagsRaised;
        }
      }
      return { tenantsScanned: orgs.length, leaveProposalsCreated, payrollFlagsRaised };
    },
  },
  {
    // MFG-07 (Cross-module 10 p. 5): Nightly production-planner MRP proposals + shopfloor-assistant OEE & scrap anomalies.
    jobId: "manufacturing-agents-sweep",
    description: "Run production-planner MRP replenishment and shopfloor-assistant scrap/downtime OEE checks.",
    owner: "inventory",
    scheduleLabel: "daily at 03:15 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.manufacturing.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runProductionPlannerForTenant, runShopfloorAssistantForTenant } = await import(
        "@/lib/manufacturing/mrpAndAgents"
      );
      let proposalsCreated = 0;
      let flagsRaised = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const p = await runProductionPlannerForTenant(o.subdomain);
        const s = await runShopfloorAssistantForTenant(o.subdomain);
        proposalsCreated += p.moProposalsCreated + p.prProposalsCreated;
        flagsRaised += s.flagsRaised;
      }
      return { tenantsScanned: orgs.length, proposalsCreated, flagsRaised };
    },
  },
  {
    // CRM-07 (Cross-module 11 pp. 4-6): Daily CRM deal-coach, service-triage and renewal-manager sweep.
    jobId: "crm-agents-sweep",
    description: "Run deal-coach stalled deals, service-triage inbound cases, and renewal-manager health alerts.",
    owner: "crm",
    scheduleLabel: "daily at 03:30 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.crm.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runCrmAgentsSweepForTenant } = await import("@/lib/crm/crmAgents");
      let proposalsCreated = 0;
      let casesTriaged = 0;
      let renewalAlerts = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await runCrmAgentsSweepForTenant(o.subdomain);
        proposalsCreated += r.coachProposals + r.renewalDrafts;
        casesTriaged += r.casesTriaged;
        renewalAlerts += r.renewalAlerts;
      }
      return { tenantsScanned: orgs.length, proposalsCreated, casesTriaged, renewalAlerts };
    },
  },
  {
    // LOG-06 (Cross-module 13): Daily trade-compliance HS code & e-way bill audit sweep.
    jobId: "logistics-agents-sweep",
    description: "Run trade-compliance HS tariff and e-way bill expiry validation on active logistics shipments.",
    owner: "inventory",
    scheduleLabel: "daily at 03:45 UTC",
    intervalMinutes: 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.modules.logistics.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runTradeComplianceForTenant } = await import("@/lib/logistics/tradeComplianceAgent");
      let flagsRaised = 0;
      let proposalsCreated = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await runTradeComplianceForTenant(o.subdomain);
        flagsRaised += r.flagsRaised;
        proposalsCreated += r.proposalsCreated;
      }
      return { tenantsScanned: orgs.length, flagsRaised, proposalsCreated };
    },
  },
  {
    // PRJ-07 (Cross-module 12): Weekly project-controller budget overrun & EAC change oversight.
    jobId: "projects-agents-sweep",
    description: "Run project-controller EAC overrun checks, unapproved timesheet alerts, and task progress oversight.",
    owner: "project",
    scheduleLabel: "weekly on Monday at 04:00 UTC",
    intervalMinutes: 7 * 24 * 60,
    handler: async () => {
      await connectDB();
      const orgs = await Organization.find({ "settings.kernel.projects.enabled": true })
        .select("subdomain")
        .lean<Array<{ subdomain?: string }>>();
      const { runProjectControllerForTenant } = await import("@/lib/projects/projectControllerAgent");
      let flagsRaised = 0;
      let proposalsCreated = 0;
      for (const o of orgs) {
        if (!o.subdomain) continue;
        const r = await runProjectControllerForTenant(o.subdomain);
        flagsRaised += r.flagsRaised;
        proposalsCreated += r.proposalsCreated;
      }
      return { tenantsScanned: orgs.length, flagsRaised, proposalsCreated };
    },
  },
  {
    // JRN-03: a journal with "Reverse on" gets its reversal on that day.
    jobId: "journal-reversals",
    description: "Post the reversals planned on journals and the due entries of approved prepaid and depreciation schedules; one in a locked period waits.",
    owner: "finance",
    scheduleLabel: "hourly",
    intervalMinutes: 60,
    handler: async () => {
      await connectDB();
      const { runDueReversals } = await import("@/lib/accounting/scheduledReversals");
      const { runDueSchedules } = await import("@/lib/accounting/scheduledEntries");
      return { ...(await runDueReversals()), schedules: await runDueSchedules() };
    },
  },
];

export function getJobDefinition(jobId: string): JobDefinition | undefined {
  return JOB_REGISTRY.find((j) => j.jobId === jobId);
}
