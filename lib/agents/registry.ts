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
  module: "platform" | "sales" | "inventory" | "procurement" | "manufacturing" | "hr" | "crm" | "projects" | "logistics";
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
}

const a = (d: Omit<AgentDef, "evalSet">): AgentDef => ({ ...d, evalSet: `EVAL-${d.id}` });
// Ceilings that allow any automatic action map to "execute"; PLT-14 checkpoints gate it. ap-clerk: AUTO (D42, p. 17 example: bills from a known vendor).
const SUGGEST: AiAutonomyLevel = "recommend";
const AUTO: AiAutonomyLevel = "execute";

export const AGENTS: readonly AgentDef[] = [
  a({ id: "party-steward", label: "Party steward", module: "platform", listensTo: ["party.created", "nightly"], proposes: "Merge duplicates, fill GSTIN data, block cancelled GSTINs", kinds: ["update_master"], ceiling: "Auto when GSTIN matches exactly; else suggest", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "workflow-builder", label: "Workflow builder", module: "platform", listensTo: ["user.request"], proposes: "Draft workflow", kinds: ["create_doc"], ceiling: "Suggest only", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "aupulens", label: "Aupulens", module: "platform", listensTo: ["user.question"], proposes: "Answers with citations; any propose_*", kinds: [...PROPOSAL_KINDS], ceiling: "Suggest only", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "sales-desk", label: "Sales desk", module: "sales", listensTo: ["crm.opportunity.stage_changed", "inbound.email"], proposes: "Draft quote with price list, discount within policy, delivery date from ATP", kinds: ["create_doc", "message_draft"], ceiling: "Suggest; auto-send never", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "credit-controller", label: "Credit controller", module: "sales", listensTo: ["sales.order.confirm_requested"], proposes: "Hold or release against credit limit and AR ageing", kinds: ["transition"], ceiling: "Auto release under limit", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "demand-planner", label: "Demand planner", module: "inventory", listensTo: ["nightly", "inventory.move.done"], proposes: "Reorder transfers and purchase requisitions from forecast + min/max", kinds: ["create_doc"], ceiling: "Auto under ₹50,000 a line", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "inventory-valuer", label: "Inventory valuer", module: "inventory", listensTo: ["inventory.*.validated"], proposes: "Landed cost allocation, revaluation, slow-mover write-down", kinds: ["create_doc"], ceiling: "Suggest (finance guide)", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "buyer", label: "Buyer", module: "procurement", listensTo: ["purchase.requisition.approved", "purchase.rfq.replied"], proposes: "PO to best supplier by price, OTIF score, lead time", kinds: ["create_doc"], ceiling: "Suggest; auto for repeat items under policy", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "ap-clerk", label: "AP clerk", module: "procurement", listensTo: ["purchase.bill.received"], proposes: "Bill coding and 3-way match (finance guide)", kinds: ["create_doc", "transition"], ceiling: "Finance guide", defaultAutonomy: AUTO, tier: "reason" }),
  a({ id: "production-planner", label: "Production planner", module: "manufacturing", listensTo: ["sales.order.confirmed", "nightly"], proposes: "MRP: MOs, sequence on work centres, sub-assembly orders", kinds: ["create_doc", "schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "shopfloor-assistant", label: "Shop-floor assistant", module: "manufacturing", listensTo: ["mfg.operation.reported"], proposes: "Scrap reason, rework routing, OEE loss coding", kinds: ["create_doc", "schedule"], ceiling: "Auto for coding only", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "payroll-checker", label: "Payroll checker", module: "hr", listensTo: ["hr.payroll.computed"], proposes: "Variance flags vs last month, statutory limit checks", kinds: [], ceiling: "Raises attention; never auto", defaultAutonomy: "observe", tier: "fast" }),
  a({ id: "hr-ops", label: "HR ops", module: "hr", listensTo: ["hr.leave.requested", "hr.attendance.day_closed"], proposes: "Leave approval within policy, regularisation, shift fixes", kinds: ["transition", "schedule"], ceiling: "Auto for policy-clean leave", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "deal-coach", label: "Deal coach", module: "crm", listensTo: ["crm.activity.logged", "nightly"], proposes: "Risk score, next best action, follow-up email draft", kinds: ["message_draft"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "service-triage", label: "Service triage", module: "crm", listensTo: ["crm.case.created", "inbound.email"], proposes: "Category, priority, SLA, assignee, reply draft, linked invoice or delivery", kinds: ["transition", "schedule", "message_draft"], ceiling: "Auto for routing; replies suggest", defaultAutonomy: AUTO, tier: "fast" }),
  a({ id: "renewal-manager", label: "Renewal manager", module: "crm", listensTo: ["crm.contract.expiring"], proposes: "Renewal quote and subscription invoice schedule", kinds: ["create_doc", "schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "project-controller", label: "Project controller", module: "projects", listensTo: ["projects.timesheet.approved", "weekly"], proposes: "Estimate at completion, overrun alerts, re-plan", kinds: ["schedule"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
  a({ id: "trade-compliance", label: "Trade compliance", module: "logistics", listensTo: ["logistics.shipment.ready"], proposes: "HS code, e-way bill, shipping bill data, duty estimate", kinds: ["update_master", "create_doc"], ceiling: "Suggest", defaultAutonomy: SUGGEST, tier: "fast" }),
];

const BY_ID = new Map(AGENTS.map((d) => [d.id, d]));
export function getAgent(id: string): AgentDef | undefined {
  return BY_ID.get(id);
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
