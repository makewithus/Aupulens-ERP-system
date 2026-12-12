import mongoose from "mongoose";
import { WORKFLOW_SOURCE, WORKFLOW_STATUS, type IWorkflow, type IWorkflowStep } from "@/models/studio/Workflow";
import { WORKFLOW_TRIGGER_TYPE } from "@/lib/studio/catalog";
import type { WorkflowCondition } from "@/lib/studio/conditions";
import { compileGraphToRule, type WorkflowNode } from "@/lib/crm/workflowGraph";
import { canonicalCrmEventKey, slugifyWorkflowKey } from "./types";

/**
 * PLT-09 (CM03 pp. 10, 34): Converters uniting Studio workflows, CRM automation rules,
 * and CRM visual builder graphs onto the single `Workflow` model and `workflow_runs` engine.
 */

export interface LegacyCrmCondition {
  field: string;
  operator: string;
  value: unknown;
}

export interface LegacyCrmAction {
  type: string;
  payload?: Record<string, unknown>;
}

export interface LegacyCrmRuleInput {
  _id?: unknown;
  tenantId?: string;
  name: string;
  description?: string;
  trigger: string;
  entity: string;
  conditions?: LegacyCrmCondition[];
  actions?: LegacyCrmAction[];
  enabled?: boolean;
  executionCount?: number;
  lastExecutedAt?: Date;
  createdBy?: unknown;
}

const CRM_OP_TO_JSONLOGIC: Record<string, string> = {
  equals: "==",
  not_equals: "!=",
  contains: "contains",
  greater_than: ">",
  less_than: "<",
  date_before: "<",
  date_after: ">",
};

export function crmConditionsToJsonLogic(conditions: LegacyCrmCondition[] | undefined): unknown {
  if (!conditions || conditions.length === 0) return undefined;

  const clauses = conditions.map((c) => {
    const varRef = { var: `payload.${c.field}` };
    if (c.operator === "exists") {
      return c.value === false ? { "==": [varRef, null] } : { "!=": [varRef, null] };
    }
    const op = CRM_OP_TO_JSONLOGIC[c.operator] ?? "==";
    return { [op]: [varRef, c.value] };
  });

  return clauses.length === 1 ? clauses[0] : { and: clauses };
}

export function crmActionsToUnifiedSteps(entity: string, actions: LegacyCrmAction[] | undefined): IWorkflowStep[] {
  if (!Array.isArray(actions)) return [];

  return actions.map((act) => {
    const payload = (act.payload && typeof act.payload === "object" ? act.payload : {}) as Record<string, unknown>;
    switch (act.type) {
      case "trigger_approval":
        return {
          kind: "approval",
          policyKey: String(payload.policyKey ?? payload.key ?? `crm.${entity.toLowerCase()}.approve`),
          args: { entity, ...payload },
        };
      case "change_status":
        if (payload.docType) {
          return {
            kind: "action",
            action: "transition",
            args: {
              docType: String(payload.docType),
              action: String(payload.action ?? payload.status ?? ""),
              ...payload,
            },
          };
        }
        return {
          kind: "action",
          action: "change_status",
          args: { entity, ...payload },
        };
      case "update_field":
      case "assign_owner":
      case "add_tag":
        return {
          kind: "action",
          action: "set_field",
          args: {
            entity,
            fields:
              act.type === "assign_owner" && payload.ownerId
                ? { owner_id: payload.ownerId }
                : act.type === "add_tag" && payload.tag
                  ? { tag: payload.tag }
                  : payload,
          },
        };
      case "create_task":
        return {
          kind: "action",
          action: "create_task",
          args: { entity, ...payload },
        };
      case "send_notification":
        return {
          kind: "action",
          action: "notify",
          args: { ...payload },
        };
      case "send_email":
      case "send_whatsapp":
      case "send_sms":
        return {
          kind: "action",
          action: "send_message",
          args: {
            entity,
            channel: act.type === "send_email" ? "Email" : act.type === "send_whatsapp" ? "WhatsApp" : "SMS",
            ...payload,
          },
        };
      case "create_activity":
        return {
          kind: "action",
          action: "create_activity",
          args: { entity, ...payload },
        };
      case "create_related_record":
        return {
          kind: "action",
          action: "create_related_record",
          args: { entity, ...payload },
        };
      default:
        return {
          kind: "action",
          action: act.type,
          args: { entity, ...payload },
        };
    }
  });
}

export function crmRuleToUnifiedWorkflowInput(
  rule: LegacyCrmRuleInput,
  opts?: { source?: "crm_rule" | "crm_builder"; legacyKind?: "crm_rule" | "crm_builder"; tenantId?: string; createdBy?: string },
) {
  const entity = String(rule.entity || "Lead").trim();
  const triggerName = String(rule.trigger || "record_created").trim();
  const eventKey = canonicalCrmEventKey(entity, triggerName);
  const enabled = rule.enabled !== false;
  const source = opts?.source ?? WORKFLOW_SOURCE.CRM_RULE;

  const conditions: WorkflowCondition[] = (rule.conditions ?? []).map((c) => ({
    field: c.field,
    operator: (c.operator as any) || "equals",
    value: c.value,
  }));

  const legacyId = rule._id ? String(rule._id) : undefined;
  const suffix = legacyId ? legacyId.slice(-6) : Date.now().toString(36);

  return {
    ...(opts?.tenantId || rule.tenantId ? { tenantId: String(opts?.tenantId ?? rule.tenantId) } : {}),
    key: `${source === WORKFLOW_SOURCE.CRM_BUILDER ? "crm-builder" : "crm-rule"}-${slugifyWorkflowKey(rule.name, suffix)}`,
    name: String(rule.name || "Untitled CRM Workflow").trim(),
    ...(rule.description ? { description: rule.description } : {}),
    entity,
    triggerType: WORKFLOW_TRIGGER_TYPE.EVENT,
    eventKey,
    trigger: { event: eventKey, entity },
    conditions,
    conditionsJsonLogic: crmConditionsToJsonLogic(rule.conditions),
    steps: crmActionsToUnifiedSteps(entity, rule.actions),
    enabled,
    status: enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.PAUSED,
    source,
    executionCount: Number(rule.executionCount ?? 0),
    ...(rule.lastExecutedAt ? { lastRunAt: rule.lastExecutedAt } : {}),
    ...(legacyId ? { legacyRef: { kind: opts?.legacyKind ?? "crm_rule", id: legacyId } } : {}),
    ...(opts?.createdBy || rule.createdBy
      ? {
          createdBy: new mongoose.Types.ObjectId(String(opts?.createdBy ?? rule.createdBy)),
        }
      : {}),
  };
}

export function crmWorkflowDefinitionToUnifiedInput(def: {
  _id?: unknown;
  tenantId: string;
  name: string;
  description?: string;
  entity: string;
  trigger: string;
  isActive?: boolean;
  compiledActions?: Array<{ type: string; payload?: Record<string, unknown> }>;
  nodes?: Array<{ data?: Record<string, any> }>;
  createdBy: unknown;
}) {
  const condNodes: LegacyCrmCondition[] = (def.nodes ?? [])
    .filter((n) => n?.data?.kind === "condition" && n.data.field)
    .map((n) => ({
      field: String(n.data!.field),
      operator: String(n.data!.operator || "equals"),
      value: n.data!.value,
    }));

  const actionNodes: LegacyCrmAction[] =
    Array.isArray(def.compiledActions) && def.compiledActions.length > 0
      ? def.compiledActions
      : (def.nodes ?? [])
          .filter((n) => n?.data?.kind === "action")
          .map((n) => ({
            type: String(n.data!.actionType || n.data!.type || "create_task"),
            payload: typeof n.data!.payload === "object" && n.data!.payload ? n.data!.payload : {},
          }));

  return crmRuleToUnifiedWorkflowInput(
    {
      _id: def._id,
      tenantId: def.tenantId,
      name: def.name,
      description: def.description,
      entity: def.entity,
      trigger: def.trigger,
      conditions: condNodes,
      actions: actionNodes,
      enabled: Boolean(def.isActive),
      createdBy: def.createdBy,
    },
    { source: WORKFLOW_SOURCE.CRM_BUILDER, legacyKind: "crm_builder" },
  );
}

/** Projects a unified Workflow document into the legacy CRM rule view expected by existing CRM UIs. */
export function unifiedWorkflowToLegacyRuleDto(wf: Record<string, any>) {
  const eventStr =
    wf.trigger && typeof wf.trigger === "object" && "event" in wf.trigger
      ? String(wf.trigger.event || "")
      : String(wf.eventKey || "");
  const parts = eventStr.split(".");
  const entity = wf.entity || (parts[0] === "crm" && parts[1] ? parts[1].charAt(0).toUpperCase() + parts[1].slice(1) : "General");
  const trigger = parts[0] === "crm" && parts.length >= 3 ? parts.slice(2).join(".") : eventStr || "manual";

  const actions = (wf.steps ?? []).map((s: IWorkflowStep) => {
    if (s.kind === "approval") {
      return { type: "trigger_approval", payload: { policyKey: s.policyKey, ...(s.args ?? {}) } };
    }
    if (s.kind === "action" || s.type) {
      const act = s.action ?? s.type ?? "log";
      const args = (s.args ?? s.params ?? {}) as Record<string, unknown>;
      if (act === "notify") return { type: "send_notification", payload: args };
      if (act === "set_field") return { type: "update_field", payload: args.fields ?? args };
      if (act === "send_message") {
        const ch = String(args.channel ?? "").toLowerCase();
        return {
          type: ch === "whatsapp" ? "send_whatsapp" : ch === "sms" ? "send_sms" : "send_email",
          payload: args,
        };
      }
      return { type: act, payload: args };
    }
    return { type: String(s.kind || "action"), payload: (s.args ?? {}) as Record<string, unknown> };
  });

  return {
    _id: wf._id,
    tenantId: wf.tenantId,
    key: wf.key,
    name: wf.name,
    description: wf.description,
    entity,
    trigger,
    conditions: (wf.conditions ?? []).map((c: any) => ({
      field: c.field,
      operator: c.operator,
      value: c.value,
    })),
    actions,
    enabled: wf.status === WORKFLOW_STATUS.LIVE || Boolean(wf.enabled),
    status: wf.status ?? (wf.enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.PAUSED),
    source: wf.source ?? WORKFLOW_SOURCE.STUDIO,
    executionCount: wf.executionCount ?? 0,
    lastExecutedAt: wf.lastRunAt,
    createdBy: wf.createdBy,
    createdAt: wf.createdAt,
    updatedAt: wf.updatedAt,
  };
}

/** Normalizes legacy Studio payload fields into synced unified trigger/status/source metadata. */
export function normalizeStudioWorkflowInput(body: Record<string, any>) {
  const triggerType =
    body.triggerType === WORKFLOW_TRIGGER_TYPE.EVENT || (body.trigger && typeof body.trigger === "object" && "event" in body.trigger)
      ? WORKFLOW_TRIGGER_TYPE.EVENT
      : WORKFLOW_TRIGGER_TYPE.MANUAL;
  const eventKey =
    body.trigger && typeof body.trigger === "object" && "event" in body.trigger
      ? String(body.trigger.event || "").trim()
      : triggerType === WORKFLOW_TRIGGER_TYPE.EVENT
        ? String(body.eventKey || "").trim()
        : "";
  const trigger =
    body.trigger && typeof body.trigger === "object"
      ? body.trigger
      : eventKey
        ? { event: eventKey }
        : { manual: true as const };

  const enabled = typeof body.enabled === "boolean" ? body.enabled : body.status === WORKFLOW_STATUS.LIVE;
  const status =
    typeof body.status === "string" && Object.values(WORKFLOW_STATUS).includes(body.status as any)
      ? body.status
      : enabled
        ? WORKFLOW_STATUS.LIVE
        : WORKFLOW_STATUS.DRAFT;

  return {
    triggerType: eventKey ? WORKFLOW_TRIGGER_TYPE.EVENT : WORKFLOW_TRIGGER_TYPE.MANUAL,
    eventKey: eventKey || undefined,
    trigger,
    enabled: status === WORKFLOW_STATUS.LIVE || enabled,
    status,
    source: WORKFLOW_SOURCE.STUDIO,
  };
}

export type CompileWorkflowResult =
  | {
      ok: true;
      workflow: ReturnType<typeof crmRuleToUnifiedWorkflowInput>;
      rule: ReturnType<typeof crmRuleToUnifiedWorkflowInput> | any;
      warnings: string[];
    }
  | { ok: false; error: string };

/** PLT-09: Compiles React Flow visual builder graph nodes directly into unified Workflow input (`source: "crm_builder"`). */
export function compileGraphToUnifiedWorkflow(name: string, nodes: WorkflowNode[]): CompileWorkflowResult {
  const res = compileGraphToRule(name, nodes);
  if (!("rule" in res)) return { ok: false, error: (res as { error: string }).error };
  return {
    ok: true,
    workflow: crmRuleToUnifiedWorkflowInput(res.rule, { source: WORKFLOW_SOURCE.CRM_BUILDER }),
    rule: res.rule,
    warnings: res.warnings,
  };
}
