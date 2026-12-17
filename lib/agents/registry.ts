/**
 * PLT-10 (Cross-module 03 pp. 12-14, D39b): registry of the module agents. Client-safe
 * (pure data, no models), so screens can show agent labels. Each agent's own logic ships with
 * its module ticket; this holds what it listens to, which proposal kinds it may raise, its
 * default ceiling, its model tier (PLT-13) and its eval set (part of the PLT-13 eval gate).
 * Per-tenant policy (`ai_policies`) is the existing `AiWorkflowPolicy` keyed by `workflowId = agent id`.
 */
import type { AiAutonomyLevel } from "@/lib/constants/statuses";

export const PROPOSAL_KINDS = ["create_doc", "transition", "update_master", "schedule", "message_draft"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export interface AgentDef {
  id: string;
  label: string;
  module: "platform" | "finance" | "sales" | "inventory" | "procurement" | "manufacturing" | "hr" | "crm" | "projects" | "logistics";
  listensTo: string[];
  proposes: string;
  kinds: ProposalKind[];
  /** The spec's "Default ceiling", verbatim. */
  ceiling: string;
  /** Highest autonomy this agent may ever reach; a tenant policy can only lower it. */
  defaultAutonomy: AiAutonomyLevel;
  tier: "reason" | "fast" | "extract";
  /** Eval suite a route change on `tier` must pass (PLT-13 gate). */
  evalSet: string;
  /** Optional PRD/legacy aliases resolved to this canonical agent id (D50). */
  aliases?: string[];
  /** Linked AI-01..AI-30 workflow IDs merged under strictest-wins policy & kill switch (D50). */
  workflows?: string[];
}

const a = (d: Omit<AgentDef, "evalSet">): AgentDef => ({ ...d, evalSet: `EVAL-${d.id}` });
// Ceilings that allow any automatic action map to "execute"; PLT-14 checkpoints gate it. ap-clerk: AUTO (D42, p. 17 example: bills from a known vendor).
const SUGGEST: AiAutonomyLevel = "recommend";
const DRAFT: AiAutonomyLevel = "draft";
const AUTO: AiAutonomyLevel = "execute";

export const AGENTS: readonly AgentDef[] = [
  a({ id: "party-steward", label: "Party steward", module: "platform", listensTo: ["party.created", "nightly"], proposes: "Merge duplicates, fill GSTIN data, block cancelled GSTINs", kinds: ["update_master"], ceiling: "Auto when GSTIN matches exactly; else suggest", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "workflow-builder", label: "Workflow builder", module: "platform", listensTo: ["user.request"], proposes: "Draft workflow", kinds: ["create_doc"], ceiling: "Suggest only", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "aupulens", label: "Aupulens", module: "platform", listensTo: ["user.question"], proposes: "Answers with citations; any propose_*", kinds: [...PROPOSAL_KINDS], ceiling: "Suggest only", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "sales-desk", label: "Sales desk", module: "sales", listensTo: ["crm.opportunity.stage_changed", "inbound.email"], proposes: "Draft quote with price list, discount within policy, delivery date from ATP", kinds: ["create_doc", "update_master", "message_draft"], ceiling: "Suggest; auto-send never", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "credit-controller", label: "Credit controller", module: "sales", listensTo: ["sales.order.confirm_requested"], proposes: "Hold or release against credit limit and AR ageing", kinds: ["transition"], ceiling: "Auto release under limit", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "demand-planner", label: "Demand planner", module: "inventory", listensTo: ["nightly", "inventory.move.done"], proposes: "Reorder transfers and purchase requisitions from forecast + min/max", kinds: ["create_doc"], ceiling: "Auto under ₹50,000 a line", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "inventory-valuer", label: "Inventory valuer", module: "inventory", listensTo: ["inventory.*.validated"], proposes: "Landed cost allocation, revaluation, slow-mover write-down", kinds: ["create_doc"], ceiling: "Suggest (finance guide)", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "buyer", label: "Buyer", module: "procurement", listensTo: ["purchase.requisition.approved", "purchase.rfq.replied"], proposes: "PO to best supplier by price, OTIF score, lead time", kinds: ["create_doc", "message_draft"], ceiling: "Suggest; auto for repeat items under policy", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "spend-auditor", label: "Spend auditor", module: "procurement", listensTo: ["purchase.order.created", "purchase.bill.received", "nightly"], proposes: "Flag 7-day split POs below approval limits and maverick bills without a PO", kinds: ["create_doc", "schedule"], ceiling: "Audit alerts only", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "ap-clerk", label: "AP clerk", aliases: ["payables", "payables-agent", "AI-06"], workflows: ["AI-01", "AI-02", "AI-06"], module: "procurement", listensTo: ["purchase.bill.received"], proposes: "Bill coding and 3-way match (finance guide)", kinds: ["create_doc", "transition", "update_master"], ceiling: "Finance guide", defaultAutonomy: AUTO, tier: "reason" }),
  a({ id: "production-planner", label: "Production planner", module: "manufacturing", listensTo: ["sales.order.confirmed", "nightly"], proposes: "MRP: MOs, sequence on work centres, sub-assembly orders", kinds: ["create_doc", "schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "shopfloor-assistant", label: "Shop-floor assistant", module: "manufacturing", listensTo: ["mfg.operation.reported"], proposes: "Scrap reason, rework routing, OEE loss coding", kinds: ["create_doc", "schedule"], ceiling: "Auto for coding only", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "payroll-checker", label: "Payroll checker", module: "hr", listensTo: ["hr.payroll.computed"], proposes: "Variance flags vs last month, statutory limit checks", kinds: [], ceiling: "Raises attention; never auto", defaultAutonomy: "observe", tier: "fast" }),
  a({ id: "hr-ops", label: "HR ops", module: "hr", listensTo: ["hr.leave.requested", "hr.attendance.day_closed"], proposes: "Leave approval within policy, regularisation, shift fixes", kinds: ["transition", "schedule"], ceiling: "Auto for policy-clean leave", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "deal-coach", label: "Deal coach", module: "crm", listensTo: ["crm.activity.logged", "nightly"], proposes: "Risk score, next best action, follow-up email draft", kinds: ["message_draft"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "service-triage", label: "Service triage", module: "crm", listensTo: ["crm.case.created", "inbound.email"], proposes: "Category, priority, SLA, assignee, reply draft, linked invoice or delivery", kinds: ["transition", "schedule", "message_draft"], ceiling: "Auto for routing; replies suggest", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "renewal-manager", label: "Renewal manager", module: "crm", listensTo: ["crm.contract.expiring"], proposes: "Renewal quote and subscription invoice schedule", kinds: ["create_doc", "schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "project-controller", label: "Project controller", module: "projects", listensTo: ["projects.timesheet.approved", "weekly"], proposes: "Estimate at completion, overrun alerts, re-plan", kinds: ["schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "trade-compliance", label: "Trade compliance", module: "logistics", listensTo: ["logistics.shipment.ready"], proposes: "HS code, e-way bill, shipping bill data, duty estimate", kinds: ["update_master", "create_doc"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  // Stage 6 Finance agents (§60.11.2, D50)
  a({ id: "bank-matcher", label: "Reconcile & bank matcher", aliases: ["reconcile", "bank-reconciler", "AI-03", "AI-22"], workflows: ["AI-03", "AI-22"], module: "finance", listensTo: ["bank.statement.imported", "bank.line.unmatched"], proposes: "Match bank lines and draft fee/interest entries", kinds: ["create_doc", "transition", "update_master", "schedule"], ceiling: "Auto-reconcile unambiguous single-partner matches under cap", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "ar-collector", label: "Receivables & collections", aliases: ["receivables", "collections", "AI-05"], workflows: ["AI-05"], module: "finance", listensTo: ["sales.invoice.overdue", "receipt.short_paid"], proposes: "Reminder drafts, receipt allocations, credit hold proposals", kinds: ["create_doc", "transition", "message_draft", "schedule"], ceiling: "Auto-draft; external send and credit holds require approval", defaultAutonomy: DRAFT, tier: "reason" }),
  a({ id: "close-manager", label: "Period close controller", aliases: ["close", "close-controller", "AI-13", "AI-24", "AI-28"], workflows: ["AI-13", "AI-24", "AI-28"], module: "finance", listensTo: ["close.readiness.run", "period.closing.requested"], proposes: "Accruals, depreciation runs, cutoff checks, close blockers", kinds: ["create_doc", "transition", "schedule"], ceiling: "Recommend close adjustments; two-person period lock", defaultAutonomy: SUGGEST, tier: "reason" }),
  a({ id: "books-health", label: "Books health watchdog", aliases: ["health-watchdog", "watchdog", "AI-11", "AI-15", "AI-18", "AI-19", "AI-27", "AI-29", "AI-30"], workflows: ["AI-11", "AI-15", "AI-18", "AI-19", "AI-27", "AI-29", "AI-30"], module: "finance", listensTo: ["books.health.checked", "anomaly.detected", "audit_chain.verified"], proposes: "Self-repair proposals for invariant failures and stuck events", kinds: ["create_doc", "update_master", "schedule"], ceiling: "Recommend repair proposals for human sign-off", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "task-agent", label: "Finance goal planner", aliases: ["planner", "w6-planner"], workflows: [], module: "finance", listensTo: ["agent.task.requested", "agent.task.step_due"], proposes: "Multi-step finance plans and scheduled subtasks", kinds: ["create_doc", "transition", "update_master", "message_draft", "schedule"], ceiling: "Human approves plan before side-effect execution", defaultAutonomy: SUGGEST, tier: "reason" }),
  a({ id: "cash-agent", label: "Cash & working capital", aliases: ["cash", "working-capital", "AI-16", "AI-25"], workflows: ["AI-16", "AI-25"], module: "finance", listensTo: ["cash.forecast.requested", "working_capital.checked"], proposes: "Cashflow forecasts, sweep proposals, working capital alerts", kinds: ["create_doc", "schedule"], ceiling: "Recommend cash actions; transfers require approval", defaultAutonomy: SUGGEST, tier: "reason" }),
  a({ id: "tax-agent", label: "Tax & statutory compliance", aliases: ["tax", "gst-agent", "AI-12", "AI-17"], workflows: ["AI-12", "AI-17"], module: "finance", listensTo: ["gst.reconciliation.due", "tds.filing.due"], proposes: "GST/TDS workpapers and return reconciliation exceptions", kinds: ["create_doc", "schedule"], ceiling: "Human only — statutory filings never autonomous (AC-UPG-008)", defaultAutonomy: "never_autonomous", tier: "reason" }),
  a({ id: "expense-agent", label: "Expense & prepaid intelligence", aliases: ["expense", "prepaid", "AI-04", "AI-07", "AI-08"], workflows: ["AI-04", "AI-07", "AI-08"], module: "finance", listensTo: ["expense.submitted", "schedule.recognition.due"], proposes: "Expense coding, prepaid amortisation, and accrual schedules", kinds: ["create_doc", "transition", "schedule"], ceiling: "Auto-post known payees under cap when opted in; else draft/confirm", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "revenue-agent", label: "Revenue recognition", aliases: ["revenue", "AI-09"], workflows: ["AI-09"], module: "finance", listensTo: ["revenue.schedule.due", "sales.invoice.posted"], proposes: "Deferred revenue release schedules and cut-off adjustments", kinds: ["create_doc", "schedule"], ceiling: "Recommend revenue schedule releases", defaultAutonomy: SUGGEST, tier: "reason" }),
  a({ id: "fixed-assets-agent", label: "Fixed assets & depreciation", aliases: ["fixed-assets", "assets", "AI-10"], workflows: ["AI-10"], module: "finance", listensTo: ["asset.capitalisation.detected", "depreciation.run.due"], proposes: "Capitalisation handoffs and depreciation journal proposals", kinds: ["create_doc", "update_master", "schedule"], ceiling: "Draft asset register & depreciation entries", defaultAutonomy: DRAFT, tier: "fast" }),
  a({ id: "flux-agent", label: "Variance, policy & audit insights", aliases: ["flux", "statement-intel", "AI-14", "AI-20", "AI-21", "AI-23", "AI-26"], workflows: ["AI-14", "AI-20", "AI-21", "AI-23", "AI-26"], module: "finance", listensTo: ["statement.variance.checked", "journal.risk.scored"], proposes: "Flux commentary, policy notes, and high-risk journal reviews", kinds: ["schedule"], ceiling: "Advisory commentary only", defaultAutonomy: SUGGEST, tier: "reason" }),
];

const BY_ID = new Map<string, AgentDef>();
for (const def of AGENTS) {
  BY_ID.set(def.id, def);
  for (const alias of def.aliases ?? []) {
    if (!BY_ID.has(alias)) BY_ID.set(alias, def);
  }
}

export function getAgent(idOrAlias: string): AgentDef | undefined {
  return BY_ID.get(idOrAlias);
}

/** Resolves a PRD/legacy alias or workflow alias to its canonical agent id. */
export function resolveAgentId(idOrAlias: string): string {
  return BY_ID.get(idOrAlias)?.id ?? idOrAlias;
}

/** Returns canonical agent id plus any linked AI-xx workflow IDs for policy/kill-switch checks. */
export function linkedWorkflowIds(idOrAlias: string): string[] {
  const def = BY_ID.get(idOrAlias);
  if (!def) return [idOrAlias];
  return Array.from(new Set([def.id, ...(def.workflows ?? [])]));
}

/** Eval sets of the agents running on `tier` (read by the PLT-13 eval gate). */
export function agentEvalSets(tier: string): string[] {
  return AGENTS.filter((d) => d.tier === tier).map((d) => d.evalSet);
}

export const PROPOSAL_KIND_LABELS: Record<ProposalKind, string> = {
  create_doc: "Create document",
  transition: "Run action",
  update_master: "Update master data",
  schedule: "Schedule",
  message_draft: "Message draft",
};
