import dbConnect from "@/lib/db";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import Workflow from "@/models/studio/Workflow";
import { crmRuleToUnifiedWorkflowInput } from "@/lib/workflows/converters";
import { dispatchWorkflowEvent, executeUnifiedWorkflow } from "@/lib/workflows/engine";
import { canonicalCrmEventKey } from "@/lib/workflows/types";

/**
 * PLT-09 (CM03 pp. 10, 34): Retired standalone CRM automation executor in favor of
 * the unified workflow engine (`lib/workflows/engine.ts`). Executes unified `Workflow`
 * docs matching `crm.<entity>.<trigger>` and falls back cleanly for any unmigrated legacy
 * `CrmAutomationRule` rows (skipping rules already converted via `legacyRef.id`).
 */
export async function triggerAutomation(
  tenantId: string,
  trigger: string,
  entity: string,
  entityId: string,
  payload: Record<string, unknown> | any,
) {
  await dbConnect();

  const eventKey = canonicalCrmEventKey(entity, trigger);
  const enrichedPayload: Record<string, unknown> = {
    ...(payload && typeof payload === "object" ? payload : {}),
    entity,
    trigger,
    documentId: entityId,
  };

  // 1. Dispatch all matching live unified Workflows (including converted CRM rules/builder workflows)
  await dispatchWorkflowEvent(tenantId, eventKey, enrichedPayload);

  // 2. Any pre-migration CrmAutomationRule rows not yet represented in `workflows.legacyRef`
  const unmigratedRules = await CrmAutomationRule.find({
    tenantId,
    trigger,
    entity,
    enabled: true,
  }).lean();
  if (unmigratedRules.length === 0) return;

  const migratedIds = new Set(
    (
      await Workflow.find(
        {
          tenantId,
          "legacyRef.kind": "crm_rule",
          "legacyRef.id": { $in: unmigratedRules.map((r) => String(r._id)) },
        },
        "legacyRef.id",
      ).lean()
    ).map((w: any) => String(w.legacyRef?.id)),
  );

  for (const rule of unmigratedRules) {
    if (migratedIds.has(String(rule._id))) continue;
    try {
      const unifiedSpec = crmRuleToUnifiedWorkflowInput(rule as any, {
        source: "crm_rule",
        legacyKind: "crm_rule",
      });
      // Persist once lazily or execute cleanly via the unified step runner with persisted unified doc
      const wfDoc = await Workflow.findOneAndUpdate(
        { tenantId, "legacyRef.kind": "crm_rule", "legacyRef.id": String(rule._id) },
        { $setOnInsert: unifiedSpec },
        { upsert: true, new: true },
      );
      await executeUnifiedWorkflow(wfDoc, {
        payload: enrichedPayload,
        trigger: `event:${eventKey}`,
        userId: String(rule.createdBy),
        executionMode: "live",
      });
      await CrmAutomationRule.updateOne(
        { _id: rule._id },
        { $inc: { executionCount: 1 }, $set: { lastExecutedAt: new Date() } },
      );
    } catch {
      // Per-rule error isolation matches previous behavior
    }
  }
}
