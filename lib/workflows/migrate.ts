import Workflow, { WORKFLOW_SOURCE, WORKFLOW_STATUS } from "@/models/studio/Workflow";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import CrmWorkflowDefinition from "@/models/crm/WorkflowDefinition";
import { WORKFLOW_TRIGGER_TYPE } from "@/lib/studio/catalog";
import {
  crmRuleToUnifiedWorkflowInput,
  crmWorkflowDefinitionToUnifiedInput,
} from "./converters";
import { slugifyWorkflowKey } from "./types";

/**
 * PLT-09 (CM03 pp. 10, 34): Idempotent migration from legacy `CrmAutomationRule`,
 * `CrmWorkflowDefinition`, and pre-P5 `Workflow` docs into the unified `Workflow` engine.
 * Dry run by default (`apply: false`).
 */

export interface WorkflowMigrationSummary {
  dryRun: boolean;
  crmRulesScanned: number;
  crmDefinitionsScanned: number;
  studioNormalized: number;
  created: number;
  skippedAlreadyMigrated: number;
}

export async function migrateLegacyWorkflows(
  tenantId?: string,
  opts: { apply?: boolean } = {},
): Promise<WorkflowMigrationSummary> {
  const apply = Boolean(opts.apply);
  const scope = tenantId ? { tenantId } : {};

  const summary: WorkflowMigrationSummary = {
    dryRun: !apply,
    crmRulesScanned: 0,
    crmDefinitionsScanned: 0,
    studioNormalized: 0,
    created: 0,
    skippedAlreadyMigrated: 0,
  };

  // 1. CrmAutomationRule -> Workflow (source: crm_rule)
  const rules = await CrmAutomationRule.find(scope).lean();
  summary.crmRulesScanned = rules.length;
  for (const rule of rules) {
    const existing = await Workflow.findOne({
      tenantId: rule.tenantId,
      "legacyRef.kind": "crm_rule",
      "legacyRef.id": String(rule._id),
    }).lean();
    if (existing) {
      summary.skippedAlreadyMigrated += 1;
      continue;
    }
    if (apply) {
      const spec = crmRuleToUnifiedWorkflowInput(rule as any, {
        source: WORKFLOW_SOURCE.CRM_RULE,
        legacyKind: "crm_rule",
      });
      await Workflow.create(spec);
    }
    summary.created += 1;
  }

  // 2. CrmWorkflowDefinition -> Workflow (source: crm_builder)
  const defs = await CrmWorkflowDefinition.find(scope).lean();
  summary.crmDefinitionsScanned = defs.length;
  for (const def of defs) {
    const existing = await Workflow.findOne({
      tenantId: def.tenantId,
      "legacyRef.kind": "crm_builder",
      "legacyRef.id": String(def._id),
    }).lean();
    if (existing) {
      summary.skippedAlreadyMigrated += 1;
      continue;
    }
    if (apply) {
      const spec = crmWorkflowDefinitionToUnifiedInput(def as any);
      await Workflow.create(spec);
    }
    summary.created += 1;
  }

  // 3. Normalize legacy Studio workflows missing unified trigger/status/key
  const legacyStudio = await Workflow.find({
    ...scope,
    $or: [{ trigger: { $exists: false } }, { status: { $exists: false } }, { key: { $exists: false } }],
  }).lean();
  summary.studioNormalized = legacyStudio.length;

  if (apply) {
    for (const wf of legacyStudio) {
      const isEvent = wf.triggerType === WORKFLOW_TRIGGER_TYPE.EVENT && wf.eventKey;
      await Workflow.updateOne(
        { _id: wf._id },
        {
          $set: {
            key: wf.key || slugifyWorkflowKey(wf.name, String(wf._id).slice(-6)),
            trigger: wf.trigger ?? (isEvent ? { event: wf.eventKey } : { manual: true }),
            status: wf.status ?? (wf.enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.PAUSED),
            source: wf.source ?? WORKFLOW_SOURCE.STUDIO,
          },
        },
      );
    }
  }

  return summary;
}

