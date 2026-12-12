import mongoose, { Model, Schema } from "mongoose";
import { WORKFLOW_TRIGGER_TYPE, type WorkflowTriggerType } from "@/lib/studio/catalog";
import type { WorkflowCondition } from "@/lib/studio/conditions";

/**
 * PLT-08 / PLT-09 (CM03 pp. 9-10, 34): Unified Workflow definition across
 * Studio, CRM automation rules, CRM visual builder, Marketplace templates, and AI suggestions.
 * Retains legacy Studio fields (`triggerType`, `eventKey`, `conditions`, `enabled`) for full
 * backward compatibility while carrying canonical P5 `trigger`, `conditionsJsonLogic`,
 * `steps` (action | approval | agent | wait), `status`, and `source`.
 */

export const WORKFLOW_STATUS = {
  DRAFT: "draft",
  TESTING: "testing",
  LIVE: "live",
  PAUSED: "paused",
} as const;
export type WorkflowLifecycleStatus = (typeof WORKFLOW_STATUS)[keyof typeof WORKFLOW_STATUS];

export const WORKFLOW_SOURCE = {
  STUDIO: "studio",
  CRM_RULE: "crm_rule",
  CRM_BUILDER: "crm_builder",
  MARKETPLACE: "marketplace",
  AGENT_SUGGESTED: "agent_suggested",
} as const;
export type WorkflowSource = (typeof WORKFLOW_SOURCE)[keyof typeof WORKFLOW_SOURCE];

export type WorkflowTriggerDef =
  | { event: string; entity?: string }
  | { cron: string; entity?: string }
  | { manual: true; entity?: string };

export interface IWorkflowStep {
  /** Legacy Studio format (`log`, `notify`, `webhook`, `ai_summarize`, `set_context`) */
  type?: string;
  params?: Record<string, unknown>;
  /** P5 unified step union */
  kind?: "action" | "approval" | "agent" | "wait";
  action?:
    | "transition"
    | "notify"
    | "create_task"
    | "send_message"
    | "webhook"
    | "set_field"
    | "create_activity"
    | "create_related_record"
    | "log"
    | "set_context"
    | "ai_summarize"
    | string;
  args?: Record<string, unknown>;
  policyKey?: string;
  agentId?: string;
  until?: string | { event: string; match?: unknown };
  timeout?: string | number;
}

export interface IWorkflow extends mongoose.Document {
  tenantId: string;
  key?: string;
  name: string;
  description?: string;
  entity?: string;
  triggerType: WorkflowTriggerType;
  eventKey?: string; // when triggerType === "event"
  trigger?: WorkflowTriggerDef;
  conditions: WorkflowCondition[];
  conditionsJsonLogic?: unknown;
  steps: IWorkflowStep[];
  enabled: boolean;
  status: WorkflowLifecycleStatus;
  source: WorkflowSource;
  executionCount: number;
  legacyRef?: { kind: "crm_rule" | "crm_builder" | "studio"; id: string };
  version: number;
  lastRunAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const WorkflowSchema = new Schema<IWorkflow>(
  {
    tenantId: { type: String, required: true, index: true },
    key: { type: String, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String },
    entity: { type: String },
    triggerType: { type: String, enum: Object.values(WORKFLOW_TRIGGER_TYPE), default: WORKFLOW_TRIGGER_TYPE.MANUAL },
    eventKey: { type: String },
    trigger: { type: Schema.Types.Mixed },
    conditions: { type: [Schema.Types.Mixed], default: [] } as any,
    conditionsJsonLogic: { type: Schema.Types.Mixed },
    steps: { type: [Schema.Types.Mixed], default: [] } as any,
    enabled: { type: Boolean, default: false },
    status: { type: String, enum: Object.values(WORKFLOW_STATUS), default: WORKFLOW_STATUS.DRAFT },
    source: { type: String, enum: Object.values(WORKFLOW_SOURCE), default: WORKFLOW_SOURCE.STUDIO },
    executionCount: { type: Number, default: 0 },
    legacyRef: { type: Schema.Types.Mixed },
    version: { type: Number, default: 1 },
    lastRunAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

WorkflowSchema.index({ tenantId: 1, createdAt: -1 });
// Fast lookup for event dispatch: enabled/live event-workflows by key.
WorkflowSchema.index({ tenantId: 1, triggerType: 1, eventKey: 1, enabled: 1 });
WorkflowSchema.index({ tenantId: 1, status: 1, "trigger.event": 1 });
WorkflowSchema.index(
  { tenantId: 1, key: 1 },
  { unique: true, partialFilterExpression: { key: { $exists: true, $type: "string" } } },
);
WorkflowSchema.index(
  { tenantId: 1, "legacyRef.kind": 1, "legacyRef.id": 1 },
  { unique: true, partialFilterExpression: { "legacyRef.id": { $exists: true, $type: "string" } } },
);

const Workflow: Model<IWorkflow> =
  (mongoose.models.Workflow as Model<IWorkflow>) ||
  mongoose.model<IWorkflow>("Workflow", WorkflowSchema);

export default Workflow;
