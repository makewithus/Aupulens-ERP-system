/**
 * Event dispatch — the bridge from "something happened in the ERP" to "run the
 * workflows that listen for it". Any server code can call dispatchEvent(); it
 * finds enabled event-workflows for the tenant + key and runs each.
 *
 * Fire-and-forget by design: a workflow failure must never break the business
 * operation that emitted the event, so each run is isolated in try/catch and
 * failures are recorded on the WorkflowRun, not thrown back to the caller.
 */

import { dispatchWorkflowEvent } from "@/lib/workflows/engine";

/**
 * PLT-09 (CM03 pp. 10, 34): Legacy Studio event dispatcher retired onto the unified workflow engine.
 */
export async function dispatchEvent(
  tenantId: string,
  eventKey: string,
  payload: Record<string, unknown>,
): Promise<{ matched: number; ran: number }> {
  const res = await dispatchWorkflowEvent(tenantId, eventKey, payload);
  return { matched: res.matched, ran: res.ran };
}
