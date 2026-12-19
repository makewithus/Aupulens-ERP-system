/**
 * EVT-01 (D31): typed payloads for the business_events outbox. Every event key has one zod schema; a payload is
 * checked when it is enqueued (a bad one never reaches the outbox) and again by the relay before delivery (a row
 * whose stored payload no longer parses is dead-lettered, not retried). Module keys are defined by EVT-02..07 in
 * their own files with defineBusinessEvent(); this file holds only the registry. Client-safe (zod only).
 */
import { z } from "zod";

const SCHEMAS = new Map<string, z.ZodType>();

export class BusinessEventSchemaError extends Error {
  status = 422;
  constructor(readonly eventKey: string, message: string) {
    super(message);
    this.name = "BusinessEventSchemaError";
  }
}

/** Registers the payload schema of one event key. Redefining a key with a different schema is a bug. */
export function defineBusinessEvent<S extends z.ZodType>(eventKey: string, schema: S): S {
  const existing = SCHEMAS.get(eventKey);
  if (existing && existing !== schema) throw new Error(`Business event "${eventKey}" is already defined.`);
  SCHEMAS.set(eventKey, schema);
  return schema;
}

/** The validated payload, or BusinessEventSchemaError for an unknown key or a payload that does not parse. */
export function parseBusinessEvent(eventKey: string, payload: unknown): Record<string, unknown> {
  const schema = SCHEMAS.get(eventKey);
  if (!schema) throw new BusinessEventSchemaError(eventKey, `Unknown business event "${eventKey}".`);
  const res = schema.safeParse(payload);
  if (!res.success) {
    throw new BusinessEventSchemaError(eventKey, `Invalid "${eventKey}" payload: ${res.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  }
  return res.data as Record<string, unknown>;
}

/**
 * EVT-02..07 (D32): module lifecycle/posting events, payload version 1. Every module event names the document
 * (`documentId`, the key INV-5 joins on) and, for a posting, its journal and signed amount in paise.
 */
export const moduleEventV1 = z.object({
  version: z.literal(1),
  documentId: z.string().min(1),
  documentNumber: z.string().optional(),
  status: z.string().optional(),
  previousStatus: z.string().nullable().optional(),
  journalEntryId: z.string().optional(),
  amountMinor: z.number().int().optional(),
  occurredAt: z.string().datetime(),
}).strict();
export type ModuleEventV1 = z.infer<typeof moduleEventV1>;

export const MODULE_EVENT_KEYS = {
  sales: ["sales.invoice.posted", "sales.payment.posted"],
  purchase: ["purchase.bill.posted", "purchase.bill.payment_posted"],
  inventory: ["inventory.move.executed", "inventory.move.accounted"],
  manufacturing: ["mfg.order.stage_changed"],
  hr: ["hr.payroll.approved", "hr.payroll.disbursed", "hr.payroll.posted"],
  projects: ["projects.project.status_changed"],
} as const;
for (const keys of Object.values(MODULE_EVENT_KEYS)) for (const key of keys) defineBusinessEvent(key, moduleEventV1);

/** LED-03 (FTG p. 39): emitted to the outbox after a posting transaction commits. */
export const ledgerEntryPostedV1 = z.object({
  version: z.literal(1),
  entryId: z.string().min(1),
  number: z.string().min(1),
  eventType: z.string().min(1),
  docId: z.string().min(1),
  debitTotalMinor: z.number().int().nonnegative(),
  creditTotalMinor: z.number().int().nonnegative(),
  occurredAt: z.string().datetime(),
}).strict();
defineBusinessEvent("ledger.entry.posted", ledgerEntryPostedV1);

/** PLT-05 (CM03 pp. 8, 33): kernel document lifecycle event schemas. */
export const docCreatedV1 = z.object({
  version: z.literal(1),
  docType: z.string().min(1),
  documentId: z.string().min(1),
  documentNumber: z.string().optional(),
  status: z.string().min(1),
  occurredAt: z.string().datetime(),
}).strict();
defineBusinessEvent("doc.created", docCreatedV1);

export const docTransitionedV1 = z.object({
  version: z.literal(1),
  docType: z.string().min(1),
  action: z.string().min(1),
  documentId: z.string().min(1),
  documentNumber: z.string().optional(),
  status: z.string().min(1),
  previousStatus: z.string().min(1),
  occurredAt: z.string().datetime(),
}).strict();
defineBusinessEvent("doc.transitioned", docTransitionedV1);

for (const extraKey of [
  "purchase.order.status_changed",
  "purchase.order.approved",
  "purchase.requisition.status_changed",
  "purchase.rfq.status_changed",
  "purchase.return.validated",
  "purchase.bill.status_changed",
  "sales.order.status_changed",
  "sales.order.confirmed",
  "sales.quote.status_changed",
  "sales.revenue.recognised",
  "hr.payroll.computed",
  "hr.payroll.paid",
  "hr.statutory.remitted",
  "hr.expense_claim.approved",
  "hr.fnf.settled",
  "hr.employee.joined",
  "hr.employee.exited",
] as const) {
  defineBusinessEvent(extraKey, moduleEventV1);
}

/** PLT-08 / PLT-09 (CM03 pp. 9-10, 34): unified workflow, CRM automation & approval outbox payloads. */
export const workflowRecordEventV1 = z.object({
  version: z.literal(1).default(1),
  entity: z.string().optional(),
  trigger: z.string().optional(),
  documentId: z.string().min(1).optional(),
  docType: z.string().optional(),
  status: z.string().optional(),
  previousStatus: z.string().nullable().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.string().optional(),
}).passthrough();

export const WORKFLOW_BUSINESS_EVENT_KEYS = [
  "workflow.approval.decided",
  "integration.webhook",
  "customer.created",
  "invoice.created",
  "stock.low",
  "crm.record.created",
  "crm.record.field_changed",
  "crm.record.stage_changed",
  "crm.lead.record_created",
  "crm.lead.field_changed",
  "crm.lead.stage_changed",
  "crm.lead.no_activity",
  "crm.opportunity.record_created",
  "crm.opportunity.field_changed",
  "crm.opportunity.stage_changed",
  "crm.opportunity.no_activity",
  "crm.opportunity.won",
  "crm.account.record_created",
  "crm.account.field_changed",
  "crm.quote.record_created",
  "crm.quote.quote_accepted",
  "crm.quote.quote_rejected",
  "crm.quote.approval_completed",
  "crm.contract.record_created",
  "crm.contract.contract_expiring",
  "crm.case.record_created",
  "crm.case.sla_breached",
  "crm.task.overdue",
  "crm.party_health.updated",
  "crm.contract.converted_to_subscription",
] as const;

for (const wfKey of WORKFLOW_BUSINESS_EVENT_KEYS) {
  defineBusinessEvent(wfKey, workflowRecordEventV1);
}

/** PLT-10 (CM03 pp. 12, 15): an agent's message draft a person approved; a messaging handler sends it (never on proposal). */
export const agentMessageApprovedV1 = z.object({
  version: z.literal(1),
  proposalId: z.string().min(1),
  agentId: z.string().min(1),
  channel: z.enum(["email", "whatsapp"]),
  to: z.string().min(1),
  subject: z.string().optional(),
  body: z.string().min(1),
  relatedTo: z.object({ type: z.string(), id: z.string() }).optional(),
  approvedBy: z.string().min(1),
  occurredAt: z.string().datetime(),
}).strict();
defineBusinessEvent("agent.message.approved", agentMessageApprovedV1);

/** Stage 7 Wave 1 INV-04: Inventory transfer & ledger posting event schemas. */
const inventoryEventLineSchema = z.object({
  itemId: z.string().min(1),
  itemCode: z.string().optional(),
  qty: z.number().finite(),
  unitCostMinor: z.number().int().optional(),
  valueMinor: z.number().int().optional(),
  cogsValueMinor: z.number().int().optional(),
  varianceMinor: z.number().int().optional(),
  valueDeltaMinor: z.number().int().optional(),
  warehouseId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
  fromDims: z.record(z.string(), z.string()).optional(),
  toDims: z.record(z.string(), z.string()).optional(),
  accounts: z.record(z.string(), z.string()).optional(),
}).passthrough();

export const inventoryTransferLedgerV1 = z.object({
  version: z.literal(1).default(1),
  docNumber: z.string().optional(),
  documentId: z.string().optional(),
  partnerId: z.string().optional(),
  clearingAccountId: z.string().optional(),
  totalMinor: z.number().int().optional(),
  source: z.record(z.string(), z.unknown()).optional(),
  lines: z.array(inventoryEventLineSchema).optional(),
  occurredAt: z.string().optional(),
}).passthrough();

for (const invKey of [
  "inventory.receipt.validated",
  "inventory.delivery.validated",
  "inventory.adjustment.validated",
  "inventory.transfer.validated",
  "inventory.landed_cost.applied",
  "inventory.transfer.reserved",
  "inventory.transfer.cancelled",
  "inventory.transfer.returned",
] as const) {
  defineBusinessEvent(invKey, inventoryTransferLedgerV1);
}

for (const mfgKey of [
  "mfg.order.confirmed",
  "mfg.order.released",
  "mfg.order.material_issued",
  "mfg.operation.reported",
  "mfg.scrap.recorded",
  "mfg.production.completed",
  "mfg.order.closed",
] as const) {
  defineBusinessEvent(mfgKey, moduleEventV1.passthrough());
}

for (const logKey of [
  "logistics.shipment.created",
  "logistics.shipment.dispatched",
  "logistics.shipment.tracking_updated",
  "logistics.shipment.delivered",
  "logistics.customs.assessed",
  "logistics.customs.paid",
  "logistics.customs.cleared",
  "logistics.freight.billed",
] as const) {
  defineBusinessEvent(logKey, moduleEventV1.passthrough());
}

for (const prjKey of [
  "projects.task.completed",
  "projects.milestone.accepted",
  "projects.milestone.billed",
  "projects.timesheet.approved",
  "projects.cost.material_issued",
  "projects.revenue.recognised",
  "projects.project.closed",
  "projects.loss.provided",
] as const) {
  defineBusinessEvent(prjKey, moduleEventV1.passthrough());
}
