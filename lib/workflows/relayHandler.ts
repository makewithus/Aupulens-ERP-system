import { registerBusinessEventHandler, type BusinessEventHandler } from "@/lib/events/relay";
import { dispatchWorkflowEvent } from "./engine";

/**
 * PLT-08 (CM03 pp. 10, 34): Binds unified Workflow execution and waiting_event resumption
 * onto the Stage 5 business_events outbox relay (`events-relay` scheduler job).
 */

export const WORKFLOW_RELAY_HANDLER_ID = "plt-08:workflow-engine";

export const workflowRelayHandler: BusinessEventHandler = {
  id: WORKFLOW_RELAY_HANDLER_ID,
  eventKeys: ["*"],
  async handle(event, session) {
    await dispatchWorkflowEvent(event.tenantId, event.eventKey, event.payload, {
      triggerEventId: event.id,
      session,
    });
  },
};

let registered = false;

export function ensureWorkflowRelayRegistered(): void {
  if (registered) return;
  registerBusinessEventHandler(workflowRelayHandler);
  registered = true;
}

