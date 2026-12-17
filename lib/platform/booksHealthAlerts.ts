import mongoose from "mongoose";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { AI_ATTENTION_STATUS } from "@/lib/constants/statuses";
import { trackEvent } from "@/lib/platform/telemetry";

/** QA-06 / SEC-01 / AGT-07 (D43, D51): one critical finance attention item per tenant + failing books-health check, resolved when it passes. */
export type HealthCheck = "invariants" | "inv5" | "inv4" | "inv6" | "inv7" | "inv8" | "inv10" | "outbox" | "audit_chain";
export const MONITOR_WORKFLOW_ID = "books-health-monitor";

const dedupeKey = (check: HealthCheck) => `${MONITOR_WORKFLOW_ID}:${check}`;

export async function raiseBooksHealthAlert(
  tenantId: string,
  check: HealthCheck,
  what: string,
  why: string,
  proposalId?: mongoose.Types.ObjectId,
) {
  await AiAttentionItem.findOneAndUpdate(
    { tenantId, dedupeKey: dedupeKey(check) },
    {
      $set: {
        tenantId, workflowId: MONITOR_WORKFLOW_ID, kind: "exception", module: "finance", severity: "critical", priority: "critical",
        state: "open", status: AI_ATTENTION_STATUS.OPEN, what, why, subject: { type: "books_health", id: check, label: what },
        ...(proposalId ? { proposalId } : {}),
        createdBy: { kind: "system", id: MONITOR_WORKFLOW_ID }, assignee: { role: "admin" },
      },
      $unset: { resolvedAt: 1, snoozedUntil: 1 },
    },
    { upsert: true, setDefaultsOnInsert: true },
  );
  await trackEvent("BooksHealthAlert", { tenantId, check, what, why });
}

export async function resolveBooksHealthAlert(tenantId: string, check: HealthCheck) {
  await AiAttentionItem.updateOne(
    { tenantId, dedupeKey: dedupeKey(check), status: AI_ATTENTION_STATUS.OPEN },
    { $set: { status: AI_ATTENTION_STATUS.AUTO_RESOLVED, state: "done", resolvedAt: new Date() } },
  );
}

