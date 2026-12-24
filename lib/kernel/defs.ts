import Project from "@/models/shared/Project";
import PurchaseOrder, { PURCHASE_ORDER_EXTENDED_STATUSES } from "@/models/finance/PurchaseOrder";
import PurchaseRequisition, { REQUISITION_STATES } from "@/models/purchase/PurchaseRequisition";
import PurchaseRfq, { RFQ_STATES } from "@/models/purchase/PurchaseRfq";
import {
  assertRequesterOrBuyer,
  assertRequisitionApprover,
  awardRfqToSupplier,
  beforeCreatePurchaseOrder,
  beforeCreateRequisition,
  beforeCreateRfq,
  beforePatchRequisition,
  beforePatchRfq,
  normalizePurchaseOrderLinesAndTotals,
  recordRfqReplyEffect,
} from "@/lib/purchase/poEngine";
import Invoice from "@/models/finance/Invoice";
import SaleOrder, { SALES_ORDER_KERNEL_STATES } from "@/models/sales/SaleOrder";
import SalesQuotation, { SALES_QUOTE_EXTENDED_STATUSES } from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import {
  beforeCreateSaleOrder,
  beforeCreateSalesQuote,
  cancelSalesOrderEffects,
  confirmSalesOrderEffects,
  convertSalesQuoteToOrder,
  holdSalesOrderEffects,
  releaseSalesOrderEffects,
} from "@/lib/sales/salesEngine";
import StockTransfer from "@/models/inventory/StockTransfer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmCase from "@/models/crm/Case";
import CrmContract from "@/models/crm/Contract";
import LogisticsShipment, { LOGISTICS_SHIPMENT_STATES } from "@/models/logistics/LogisticsShipment";
import CustomsEntry, { CUSTOMS_ENTRY_STATES } from "@/models/logistics/CustomsEntry";
import ProjectTask, { PROJECT_TASK_STATES } from "@/models/projects/ProjectTask";
import ProjectMilestone, { PROJECT_MILESTONE_STATES } from "@/models/projects/ProjectMilestone";
import Timesheet, { TIMESHEET_STATES } from "@/models/projects/Timesheet";
import Dimension from "@/models/finance/Dimension";
import {
  beforeCreateManufacturingOrder,
  confirmMfgOrderEffects,
  releaseMfgOrderEffects,
} from "@/lib/manufacturing/mfgEngine";
import { winCrmOpportunityEffects } from "@/lib/crm/crmKernel";
import Payroll from "@/models/hr/Payroll";
import {
  computePayrollRunEffects,
  assertNoActivePayrollRun,
  finalisePayrollRunEffects,
  isKernelHrEnabled,
  lockInputsPayrollEffects,
  markPayrollPaidEffects,
  payrollMonthPeriod,
  PayrollEngineError,
} from "@/lib/hr/payrollEngine";
import {
  beforeCreateInventoryTransfer,
  createReturnTransfer,
  releaseTransferReservations,
  reserveTransferEffects,
  validateTransferEffects,
} from "@/lib/inventory/transferEngine";
import { HR_PAYROLL_ROLES, PAYROLL_PAYOUT_ROLES } from "./types";
import {
  DOCUMENT_STATUS,
  DOCUMENT_STATUS_VALUES,
  PAYROLL_ALL_STATUS_VALUES,
  PAYROLL_KERNEL_STATE,
  PAYROLL_STATUS,
  PAYROLL_STATUS_VALUES,
  PRODUCTION_STATUS,
  PRODUCTION_STATUS_VALUES,
  MFG_KERNEL_STATE,
  PRODUCTION_ALL_STATUS_VALUES,
  PROJECT_STATUS,
  PROJECT_STATUS_VALUES,
  QUOTE_STATUS,
  SALES_INVOICE_STATUS,
  SALES_INVOICE_STATUS_VALUES,
  STOCK_MOVE_STATUS,
  STOCK_MOVE_STATUS_VALUES,
} from "@/lib/constants/statuses";
import { registerDocType } from "./kernel";
import { BUYER_ROLES, INVENTORY_TRANSFER_ROLES, KernelError, type KernelPeriodModule, type PeriodCheckConfig, type TransitionDef } from "./types";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";

/**
 * PLT-05 (CM03 pp. 26-28): Canonical document type definitions registered in the Shared Document Kernel.
 * All state machines, SoD rules, period locks, and outbox transition mappings live here.
 */

function makeStandardDocumentTransitions(opts: {
  module?: KernelPeriodModule;
  statusEventKey?: string;
  allowPostedCancel?: boolean;
  getDate: PeriodCheckConfig["getDate"];
}): Record<string, TransitionDef> {
  const mkOutbox = (eventKey: string | undefined): TransitionDef["outboxEvent"] =>
    eventKey
      ? {
          eventKey,
          idempotencySuffix: (ctx) => `${ctx.doc._id}:${ctx.toState}:${Date.now()}`,
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            ...(ctx.doc.name || ctx.doc.header?.name ? { documentNumber: String(ctx.doc.name ?? ctx.doc.header?.name) } : {}),
            status: ctx.toState,
            previousStatus: ctx.previousState,
            occurredAt: new Date().toISOString(),
          }),
        }
      : undefined;

  const cancelFrom = opts.allowPostedCancel
    ? [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED]
    : [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED];

  return {
    submit: {
      name: "submit",
      label: "Submit for approval",
      from: [DOCUMENT_STATUS.DRAFT],
      to: DOCUMENT_STATUS.PENDING_APPROVAL,
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    approve: {
      name: "approve",
      label: "Approve",
      from: [DOCUMENT_STATUS.PENDING_APPROVAL],
      to: DOCUMENT_STATUS.APPROVED,
      sod: {
        notSameActorAs: ["create", "submit"],
        message: "Maker-checker violation: creator or submitter cannot approve the same document.",
      },
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    reject: {
      name: "reject",
      label: "Reject",
      from: [DOCUMENT_STATUS.PENDING_APPROVAL],
      to: DOCUMENT_STATUS.REJECTED,
      requireReason: true,
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    reopen: {
      name: "reopen",
      label: "Reopen draft",
      from: [DOCUMENT_STATUS.REJECTED],
      to: DOCUMENT_STATUS.DRAFT,
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    post: {
      name: "post",
      label: "Post",
      from: [DOCUMENT_STATUS.APPROVED],
      to: DOCUMENT_STATUS.POSTED,
      periodCheck: { module: opts.module, checkFiscalYear: true, getDate: opts.getDate },
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    close: {
      name: "close",
      label: "Close",
      from: [DOCUMENT_STATUS.POSTED],
      to: DOCUMENT_STATUS.CLOSED,
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
    cancel: {
      name: "cancel",
      label: "Cancel",
      from: cancelFrom,
      to: DOCUMENT_STATUS.CANCELLED,
      outboxEvent: mkOutbox(opts.statusEventKey),
    },
  };
}

function computePurchaseOrderTotals(lines: any[]) {
  let amountUntaxed = 0;
  let amountTax = 0;
  const normalized = lines.map((line: any) => {
    const qty = Number(line.productQty ?? 1);
    const price = Number(line.priceUnit ?? 0);
    const sub = line.priceSubtotal !== undefined ? Number(line.priceSubtotal) : Math.round(qty * price * 100) / 100;
    const taxPct = Array.isArray(line.taxIds) ? line.taxIds.reduce((s: number, t: any) => s + (Number(t?.amount ?? t) || 0), 0) : 0;
    amountUntaxed += sub;
    amountTax += Math.round(sub * (taxPct / 100) * 100) / 100;
    return {
      ...line,
      productQty: qty,
      priceSubtotal: sub,
      receivedQty: Number(line.receivedQty ?? 0),
      billedQty: Number(line.billedQty ?? 0),
    };
  });
  const amountTotal = Math.round((amountUntaxed + amountTax) * 100) / 100;
  return { normalized, totals: { amountUntaxed, amountTax, amountTotal } };
}

/** Payroll engine refusals reach the kernel's callers with their own status, not as a 500. */
const payrollEffects = <C, R>(effects: (ctx: C) => Promise<R>) => async (ctx: C) => {
  try {
    return await effects(ctx);
  } catch (error) {
    if (!(error instanceof PayrollEngineError)) throw error;
    const code = error.status === 403 ? "FORBIDDEN" : error.status === 404 ? "DOC_NOT_FOUND" : error.status === 409 ? "CONFLICT" : "GUARD_FAILED";
    throw new KernelError(code, error.message, { ...error.details, code: error.code });
  }
};

let registered = false;

export function registerCoreDocTypes(): void {
  if (registered) return;
  registered = true;

  // 1. projects.project
  const projectOutbox = {
    eventKey: "projects.project.status_changed",
    idempotencySuffix: (ctx: any) => `${ctx.doc._id}:${ctx.toState}:${Date.now()}`,
    buildPayload: (ctx: any) => ({
      version: 1,
      documentId: String(ctx.doc._id),
      documentNumber: ctx.doc.name ? String(ctx.doc.name) : undefined,
      status: ctx.toState,
      previousStatus: ctx.previousState,
      occurredAt: new Date().toISOString(),
    }),
  };

  registerDocType({
    type: "projects.project",
    model: Project,
    statusField: "status",
    initialState: PROJECT_STATUS.PLANNING,
    states: PROJECT_STATUS_VALUES,
    editableFields: [
      "name",
      "description",
      "priority",
      "progress",
      "startDate",
      "dueDate",
      "ownerId",
      "members",
      "contractType",
      "customerPartyId",
      "projectCode",
      "dimensionCode",
      "dimensionId",
      "contractValueMinor",
      "budgetCostMinor",
      "recognitionMethod",
    ],
    immutableStates: [PROJECT_STATUS.COMPLETED, PROJECT_STATUS.CANCELLED],
    getDocNumber: (d) => (d.name ? String(d.name) : undefined),
    beforeCreate: async (input, ctx) => {
      const codeRaw = String(input.projectCode ?? input.dimensionCode ?? input.name ?? "PRJ")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "-")
        .slice(0, 20);
      const code = codeRaw.startsWith("PRJ-") ? codeRaw : `PRJ-${codeRaw}`;
      const dim = await Dimension.findOneAndUpdate(
        { tenantId: ctx.tenantId, kind: "project", code },
        { $setOnInsert: { tenantId: ctx.tenantId, kind: "project", code, name: String(input.name || code), active: true } },
        { upsert: true, new: true },
      ).lean<any>();
      return {
        ...input,
        dimensionCode: dim?.code ?? code,
        ...(dim?._id ? { dimensionId: dim._id } : {}),
        ...(input.budgetCostMinor !== undefined && input.eacCostMinor === undefined
          ? { eacCostMinor: Number(input.budgetCostMinor) }
          : {}),
      };
    },
    legacyStatusMap: {
      [PROJECT_STATUS.ACTIVE]: "activate",
      [PROJECT_STATUS.ON_HOLD]: "hold",
      [PROJECT_STATUS.COMPLETED]: "complete",
      [PROJECT_STATUS.CANCELLED]: "cancel",
    },
    transitions: {
      activate: {
        name: "activate",
        label: "Activate",
        from: [PROJECT_STATUS.PLANNING, PROJECT_STATUS.ON_HOLD],
        to: PROJECT_STATUS.ACTIVE,
        outboxEvent: projectOutbox,
      },
      hold: {
        name: "hold",
        label: "Put on hold",
        from: [PROJECT_STATUS.PLANNING, PROJECT_STATUS.ACTIVE],
        to: PROJECT_STATUS.ON_HOLD,
        outboxEvent: projectOutbox,
      },
      complete: {
        name: "complete",
        label: "Complete",
        from: [PROJECT_STATUS.PLANNING, PROJECT_STATUS.ACTIVE, PROJECT_STATUS.ON_HOLD],
        to: PROJECT_STATUS.COMPLETED,
        outboxEvent: projectOutbox,
      },
      cancel: {
        name: "cancel",
        label: "Cancel",
        from: [PROJECT_STATUS.PLANNING, PROJECT_STATUS.ACTIVE, PROJECT_STATUS.ON_HOLD],
        to: PROJECT_STATUS.CANCELLED,
        outboxEvent: projectOutbox,
      },
    },
  });

  // 2. purchase.order (extended PRC-01/02)
  const basePoTransitions = makeStandardDocumentTransitions({
    module: "purchases",
    statusEventKey: "purchase.order.status_changed",
    allowPostedCancel: true,
    getDate: (d) => d.dateOrder,
  });

  registerDocType({
    type: "purchase.order",
    model: PurchaseOrder,
    statusField: "status",
    initialState: DOCUMENT_STATUS.DRAFT,
    states: PURCHASE_ORDER_EXTENDED_STATUSES,
    editableFields: [
      "name",
      "partnerId",
      "partyId",
      "dateOrder",
      "expectedDeliveryDate",
      "orderLines",
      "lines",
      "totals",
      "billToRegistrationId",
      "shipToWarehouseId",
      "placeOfSupply",
      "currency",
      "fxRate",
      "paymentTermDays",
      "requisitionId",
      "rfqId",
      "source",
    ],
    immutableStates: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED, "sent", "partially_received", "received", "billed"],
    getDocNumber: (d) => (d.name ? String(d.name) : undefined),
    defaultPeriodCheck: { module: "purchases", checkFiscalYear: true, getDate: (d) => d.dateOrder },
    beforeCreate: beforeCreatePurchaseOrder,
    beforePatch: (patch, existing) => {
      for (const k of Object.keys(patch)) {
        if (/(receivedQty|billedQty)$/.test(k)) delete patch[k];
      }
      const rawLines = patch.orderLines ?? patch.lines;
      if (Array.isArray(rawLines)) {
        const existingLines = Array.isArray(existing.orderLines) ? existing.orderLines : [];
        const linesWithProtectedQty = rawLines.map((line: any) => {
          const productId = String(line.productId?._id ?? line.productId ?? line.itemId);
          const prior =
            existingLines.find((l: any) => line._id && String(l._id) === String(line._id)) ??
            existingLines.find((l: any) => String(l.productId) === productId);
          return {
            ...line,
            receivedQty: prior?.receivedQty ?? 0,
            billedQty: prior?.billedQty ?? 0,
          };
        });
        const { normalized, totals } = normalizePurchaseOrderLinesAndTotals(linesWithProtectedQty);
        patch.orderLines = normalized;
        patch.totals = totals;
      }
      return patch;
    },
    legacyStatusMap: {
      [DOCUMENT_STATUS.PENDING_APPROVAL]: "submit",
      [DOCUMENT_STATUS.APPROVED]: "approve",
      [DOCUMENT_STATUS.REJECTED]: "reject",
      [DOCUMENT_STATUS.DRAFT]: "reopen",
      [DOCUMENT_STATUS.POSTED]: "post",
      [DOCUMENT_STATUS.CLOSED]: "close",
      [DOCUMENT_STATUS.CANCELLED]: "cancel",
    },
    transitions: {
      ...basePoTransitions,
      approve: {
        ...basePoTransitions.approve,
        from: [DOCUMENT_STATUS.PENDING_APPROVAL, "submitted"],
        roles: ["admin", "master-admin", "finance", "manager"],
        effects: async (ctx) => {
          const commitmentMinor = Number(
            ctx.doc.totals?.totalMinor ?? Math.round(Number(ctx.doc.totals?.amountTotal || 0) * 100),
          );
          // PRM4: enforce seeded ₹1,00,000 second-approver policy when enabled for this tenant.
          if (ctx.actor.kind !== "system" && commitmentMinor >= 100_000_00) {
            const policy = await PlatformApprovalPolicy.findOne({
              tenantId: ctx.tenantId,
              key: "purchase.order.above_1l",
              enabled: true,
            })
              .select("_id")
              .session(ctx.session ?? null)
              .lean();
            if (policy) {
              const reqDoc = await PlatformApprovalRequest.findOne({
                tenantId: ctx.tenantId,
                docType: "purchase.order",
                docId: String(ctx.doc._id),
                status: "approved",
              })
                .select("approverIds")
                .session(ctx.session ?? null)
                .lean<{ approverIds?: string[] }>();
              const creatorId = ctx.doc.createdBy ? String(ctx.doc.createdBy) : "";
              const hasDistinctSecond = Boolean(
                reqDoc &&
                  Array.isArray(reqDoc.approverIds) &&
                  reqDoc.approverIds.some((id) => String(id) !== ctx.actor.id && String(id) !== creatorId),
              );
              if (!hasDistinctSecond) {
                throw new KernelError(
                  "GUARD_FAILED",
                  "PO >= ₹1,00,000 requires an approved second-approver request (purchase.order.above_1l).",
                  { code: "SECOND_APPROVAL_REQUIRED", policyKey: "purchase.order.above_1l" },
                );
              }
            }
          }
          return { commitmentMinor };
        },
        outboxEvent: {
          eventKey: "purchase.order.approved",
          idempotencySuffix: (ctx) => `${ctx.doc._id}:approved`,
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            documentNumber: ctx.doc.name ? String(ctx.doc.name) : undefined,
            status: "approved",
            previousStatus: String(ctx.previousState),
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      send: {
        name: "send",
        label: "Send PO to Supplier",
        from: [DOCUMENT_STATUS.APPROVED],
        to: "sent",
        effects: async () => ({ sentAt: new Date() }),
        outboxEvent: basePoTransitions.submit.outboxEvent,
      },
      close: {
        ...basePoTransitions.close,
        from: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, "sent", "partially_received", "received", "billed"],
      },
      cancel: {
        ...basePoTransitions.cancel,
        from: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, "submitted", DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, "sent"],
      },
    },
  });

  // 2b. purchase.requisition (PRC-01)
  registerDocType({
    type: "purchase.requisition",
    model: PurchaseRequisition,
    statusField: "state",
    initialState: "draft",
    states: REQUISITION_STATES,
    editableFields: ["orgUnitId", "lines", "source"],
    immutableStates: ["approved", "ordered", "rejected", "cancelled"],
    getDocNumber: (d) => (d.number ? String(d.number) : undefined),
    defaultPeriodCheck: { module: "purchases", checkFiscalYear: true, getDate: (d) => d.createdAt },
    beforeCreate: beforeCreateRequisition,
    beforePatch: beforePatchRequisition,
    transitions: {
      submit: { name: "submit", label: "Submit Requisition", from: ["draft"], to: "submitted", guard: (ctx) => assertRequesterOrBuyer(ctx.actor, ctx.doc) },
      approve: {
        name: "approve",
        label: "Approve Requisition",
        from: ["submitted"],
        to: "approved",
        sod: {
          notSameActorAs: ["create", "submit", "update"],
          message: "Requester/submitter cannot self-approve requisition, and neither can anyone who edited it. Ask someone else to approve.",
          soleUserNotice: "You are the only active user, so you approved your own requisition. This is recorded in the audit log.",
        },
        guard: (ctx) => assertRequisitionApprover(ctx.actor), // a guard, not `roles`: the self-approval refusal comes first
      },
      reject: { name: "reject", label: "Reject Requisition", from: ["submitted"], to: "rejected", roles: ["admin", "master-admin", "finance", "manager"], requireReason: true },
      mark_ordered: { name: "mark_ordered", label: "Mark Ordered", from: ["approved"], to: "ordered", roles: BUYER_ROLES },
      cancel: { name: "cancel", label: "Cancel Requisition", from: ["draft", "submitted", "approved"], to: "cancelled", guard: (ctx) => assertRequesterOrBuyer(ctx.actor, ctx.doc) },
    },
  });

  // 2c. purchase.rfq (PRC-01)
  registerDocType({
    type: "purchase.rfq",
    model: PurchaseRfq,
    statusField: "state",
    initialState: "draft",
    states: RFQ_STATES,
    editableFields: ["requisitionIds", "invitedPartyIds", "lines"],
    immutableStates: ["closed", "awarded", "cancelled"],
    getDocNumber: (d) => (d.number ? String(d.number) : undefined),
    defaultPeriodCheck: { module: "purchases", checkFiscalYear: true, getDate: (d) => d.createdAt },
    beforeCreate: beforeCreateRfq,
    beforePatch: beforePatchRfq,
    transitions: {
      send: { name: "send", label: "Send RFQ", from: ["draft"], to: "sent", roles: BUYER_ROLES },
      record_reply: { name: "record_reply", label: "Record Supplier Reply", from: ["sent", "closed"], to: "closed", roles: BUYER_ROLES, effects: recordRfqReplyEffect },
      close: { name: "close", label: "Close RFQ", from: ["sent"], to: "closed", roles: BUYER_ROLES },
      award: { name: "award", label: "Award RFQ & Create PO", from: ["sent", "closed"], to: "awarded", roles: BUYER_ROLES, effects: awardRfqToSupplier },
      cancel: { name: "cancel", label: "Cancel RFQ", from: ["draft", "sent"], to: "cancelled", roles: BUYER_ROLES },
    },
  });

  // 3. purchase.bill: approving posts the journal, which only the bill's own route does.
  const billTransitions = makeStandardDocumentTransitions({
    module: "purchases",
    statusEventKey: "purchase.bill.status_changed",
    getDate: (d) => d.invoiceDate,
  });
  billTransitions.approve.guard = billTransitions.post.guard = () => {
    throw new KernelError("GUARD_FAILED", "Approve the bill in Finance > Bills so its journal posts with it.", { subCode: "USE_POSTING_API" });
  };
  registerDocType({
    type: "purchase.bill",
    model: Invoice,
    statusField: "state",
    initialState: DOCUMENT_STATUS.DRAFT,
    states: DOCUMENT_STATUS_VALUES,
    editableFields: [
      "name",
      "partnerId",
      "vendorId",
      "invoiceDate",
      "dueDate",
      "invoiceLines",
      "purchaseOrderId",
      "poReference",
      "grnReference",
      "poMatchType",
      "poMatchStatus",
      "gstInputEligible",
      "supplierState",
      "placeOfSupply",
      "tdsSection",
      "tdsMinor",
      "discrepancyNotes",
      "manualReviewRequired",
    ],
    immutableStates: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED],
    getDocNumber: (d) => (d.name ? String(d.name) : undefined),
    defaultPeriodCheck: { module: "purchases", checkFiscalYear: true, getDate: (d) => d.invoiceDate },
    beforeCreate: (input) => {
      input.moveType = "in_invoice";
      return input;
    },
    legacyStatusMap: {
      [DOCUMENT_STATUS.PENDING_APPROVAL]: "submit",
      [DOCUMENT_STATUS.APPROVED]: "approve",
      [DOCUMENT_STATUS.REJECTED]: "reject",
      [DOCUMENT_STATUS.DRAFT]: "reopen",
      [DOCUMENT_STATUS.POSTED]: "post",
      [DOCUMENT_STATUS.CLOSED]: "close",
      [DOCUMENT_STATUS.CANCELLED]: "cancel",
    },
    transitions: billTransitions,
  });

  // 4. sales.order
  registerDocType({
    type: "sales.order",
    model: SaleOrder,
    statusField: "status",
    initialState: DOCUMENT_STATUS.DRAFT,
    states: SALES_ORDER_KERNEL_STATES,
    editableFields: ["header", "orderLines", "otherInfo", "totals", "partyId", "placeOfSupply", "invoicePolicy", "customerPoRef"],
    immutableStates: ["invoiced", DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED],
    getDocNumber: (d) => (d.header?.name ? String(d.header.name) : undefined),
    defaultPeriodCheck: { module: "sales", checkFiscalYear: true, getDate: (d) => d.header?.dateOrder },
    beforeCreate: beforeCreateSaleOrder,
    legacyStatusMap: {
      [DOCUMENT_STATUS.PENDING_APPROVAL]: "submit",
      [DOCUMENT_STATUS.APPROVED]: "approve",
      [DOCUMENT_STATUS.REJECTED]: "reject",
      [DOCUMENT_STATUS.DRAFT]: "reopen",
      [DOCUMENT_STATUS.POSTED]: "post",
      [DOCUMENT_STATUS.CLOSED]: "close",
      [DOCUMENT_STATUS.CANCELLED]: "cancel",
    },
    transitions: {
      ...makeStandardDocumentTransitions({
        module: "sales",
        statusEventKey: "sales.order.status_changed",
        getDate: (d) => d.header?.dateOrder,
      }),
      confirm: {
        name: "confirm",
        label: "Confirm Order (Credit + ATP + Delivery)",
        from: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.APPROVED, "on_hold"],
        to: "confirmed",
        periodCheck: { module: "sales", checkFiscalYear: true, getDate: (d) => d.header?.dateOrder },
        effects: confirmSalesOrderEffects,
      },
      hold: {
        name: "hold",
        label: "Credit Hold",
        from: [DOCUMENT_STATUS.DRAFT, "confirmed"],
        to: "on_hold",
        requireReason: true,
        effects: holdSalesOrderEffects,
      },
      release: {
        name: "release",
        label: "Release Credit Hold",
        from: ["on_hold"],
        to: "confirmed",
        roles: ["admin", "master-admin", "finance", "credit_controller"],
        requireReason: true,
        sod: {
          notSameActorAs: ["create", "confirm"],
          message: "Maker-checker violation: order creator or confirmer cannot release the credit hold.",
        },
        effects: releaseSalesOrderEffects,
      },
      close: {
        name: "close",
        label: "Close",
        from: ["confirmed", "delivered", "invoiced", DOCUMENT_STATUS.POSTED],
        to: DOCUMENT_STATUS.CLOSED,
      },
      cancel: {
        name: "cancel",
        label: "Cancel Order",
        from: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED, "on_hold", "confirmed"],
        to: DOCUMENT_STATUS.CANCELLED,
        effects: cancelSalesOrderEffects,
      },
    },
  });

  // 5. sales.quote
  registerDocType({
    type: "sales.quote",
    model: SalesQuotation,
    statusField: "status",
    initialState: QUOTE_STATUS.DRAFT,
    states: SALES_QUOTE_EXTENDED_STATUSES,
    editableFields: ["quoteNumber", "expiryDate", "lineItems", "terms", "customerNotes", "extraDiscount", "totalAmount", "partyId"],
    immutableStates: ["converted", QUOTE_STATUS.INVOICED, QUOTE_STATUS.REJECTED, "expired"],
    getDocNumber: (d) => (d.quoteNumber ? String(d.quoteNumber) : undefined),
    defaultPeriodCheck: { module: "sales", checkFiscalYear: true, getDate: (d) => d.quoteDate },
    beforeCreate: beforeCreateSalesQuote,
    transitions: {
      submit: { name: "submit", label: "Submit for discount approval", from: [QUOTE_STATUS.DRAFT], to: "pending_approval" },
      approve: {
        name: "approve",
        label: "Approve",
        from: ["pending_approval"],
        to: "approved",
        sod: { notSameActorAs: ["create", "submit"] },
      },
      send: { name: "send", label: "Send Quote", from: [QUOTE_STATUS.DRAFT, "approved"], to: QUOTE_STATUS.SENT },
      accept: { name: "accept", label: "Accept Quote", from: [QUOTE_STATUS.DRAFT, "approved", QUOTE_STATUS.SENT], to: QUOTE_STATUS.ACCEPTED },
      reject: { name: "reject", label: "Reject Quote", from: ["pending_approval", QUOTE_STATUS.SENT], to: QUOTE_STATUS.REJECTED, requireReason: true },
      expire: { name: "expire", label: "Expire", from: [QUOTE_STATUS.DRAFT, "approved", QUOTE_STATUS.SENT], to: "expired" },
      convert: {
        name: "convert",
        label: "Convert to Sales Order",
        from: [QUOTE_STATUS.DRAFT, "approved", QUOTE_STATUS.SENT, QUOTE_STATUS.ACCEPTED],
        to: "converted",
        effects: convertSalesQuoteToOrder,
      },
    },
  });

  // 6. sales.invoice
  registerDocType({
    type: "sales.invoice",
    model: SalesInvoice,
    statusField: "status",
    initialState: SALES_INVOICE_STATUS.DRAFT,
    states: SALES_INVOICE_STATUS_VALUES,
    editableFields: ["number", "customerId", "partyId", "salesOrderId", "invoiceDate", "dueDate", "reference", "placeOfSupply", "exportUnderLut", "lutNumber", "lineItems", "notes", "terms"],
    immutableStates: [SALES_INVOICE_STATUS.PAID, SALES_INVOICE_STATUS.CANCELLED],
    getDocNumber: (d) => (d.number ? String(d.number) : undefined),
    defaultPeriodCheck: { module: "sales", checkFiscalYear: true, getDate: (d) => d.invoiceDate },
    transitions: {
      save: {
        name: "save",
        label: "Save / Finalize",
        from: [SALES_INVOICE_STATUS.DRAFT],
        to: SALES_INVOICE_STATUS.SAVED,
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Save the invoice in Sales so its journal posts with it.", { subCode: "USE_POSTING_API" });
        },
      },
      mark_overdue: {
        name: "mark_overdue",
        label: "Mark overdue",
        from: [SALES_INVOICE_STATUS.SAVED, SALES_INVOICE_STATUS.PARTIALLY_PAID],
        to: SALES_INVOICE_STATUS.OVERDUE,
      },
      cancel: {
        name: "cancel",
        label: "Cancel",
        from: [SALES_INVOICE_STATUS.DRAFT, SALES_INVOICE_STATUS.SAVED],
        to: SALES_INVOICE_STATUS.CANCELLED,
        guard: (ctx) => {
          if (ctx.previousState !== SALES_INVOICE_STATUS.DRAFT) throw new KernelError("GUARD_FAILED", "Cancel the invoice in Sales so its journal is reversed with it.", { subCode: "USE_POSTING_API" });
        },
      },
    },
  });

  // 7. inventory.transfer (INV-01: kernel transfer document driving append-only stock_moves, layers, quants, and postEvent journals)
  registerDocType({
    type: "inventory.transfer",
    model: InventoryTransfer,
    statusField: "state",
    initialState: "draft",
    states: ["draft", "ready", "qc", "done", "cancelled"] as const,
    editableFields: ["operation", "partyId", "warehouseId", "source", "lines", "scheduledAt"],
    immutableStates: ["done", "cancelled"],
    getDocNumber: (d) => (d.number ? String(d.number) : undefined),
    defaultPeriodCheck: { checkFiscalYear: true, getDate: (d) => d.doneAt ?? d.scheduledAt },
    beforeCreate: beforeCreateInventoryTransfer,
    transitions: {
      confirm: {
        name: "confirm",
        label: "Mark Ready",
        from: ["draft"],
        to: "ready",
        roles: INVENTORY_TRANSFER_ROLES,
      },
      reserve: {
        name: "reserve",
        label: "Reserve Stock",
        from: ["draft"],
        to: "ready",
        roles: [...INVENTORY_TRANSFER_ROLES, "sales"],
        effects: reserveTransferEffects,
        outboxEvent: {
          eventKey: "inventory.transfer.reserved",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            docNumber: ctx.doc.number,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      submit_qc: {
        name: "submit_qc",
        label: "Send to QC",
        from: ["draft", "ready"],
        to: "qc",
        roles: INVENTORY_TRANSFER_ROLES,
      },
      validate: {
        name: "validate",
        label: "Validate Transfer",
        from: ["draft", "ready", "qc"],
        to: "done",
        roles: INVENTORY_TRANSFER_ROLES,
        // The lock follows the journal: receipts are purchases, deliveries sales, the rest the accountant's. No date means today.
        periodCheck: {
          module: (d) => (["receipt", "return_out"].includes(d.operation) ? "purchases" : ["delivery", "return_in"].includes(d.operation) ? "sales" : "accountant"),
          checkFiscalYear: true,
          getDate: (d, p) => (p?.doneAt as string) || d.scheduledAt || new Date(),
        },
        effects: validateTransferEffects,
      },
      cancel: {
        name: "cancel",
        label: "Cancel",
        from: ["draft", "ready", "qc"],
        to: "cancelled",
        roles: INVENTORY_TRANSFER_ROLES,
        effects: async (ctx) => {
          await releaseTransferReservations(ctx);
        },
        outboxEvent: {
          eventKey: "inventory.transfer.cancelled",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            docNumber: ctx.doc.number,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      return: {
        name: "return",
        label: "Create Return Transfer",
        from: ["done"],
        to: "done",
        roles: INVENTORY_TRANSFER_ROLES,
        effects: async (ctx) => {
          const created = await createReturnTransfer(ctx.tenantId, String(ctx.doc._id), ctx.actor);
          return { lastReturnTransferId: created.doc?._id };
        },
        outboxEvent: {
          eventKey: "inventory.transfer.returned",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            docNumber: ctx.doc.number,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
    },
  });

  // 8. mfg.production_order
  registerDocType({
    type: "mfg.production_order",
    model: ManufacturingOrder,
    statusField: "productionStatus",
    initialState: PRODUCTION_STATUS.DEMAND_FORECAST,
    states: PRODUCTION_ALL_STATUS_VALUES,
    editableFields: ["header", "components_tab", "miscellaneous", "demandSource", "orgUnitId", "bomIdV2", "routingId", "warehouseId", "plannedStart", "plannedEnd", "dims", "kernelMode"],
    immutableStates: [PRODUCTION_STATUS.FINISHED, MFG_KERNEL_STATE.CLOSED, PRODUCTION_STATUS.CANCELLED],
    getDocNumber: (d) => (d.number ? String(d.number) : d.header?.name ? String(d.header.name) : undefined),
    defaultPeriodCheck: { checkFiscalYear: true, getDate: (d) => d.header?.scheduledDate },
    beforeCreate: beforeCreateManufacturingOrder,
    transitions: {
      confirm_order: { name: "confirm_order", label: "Confirm order", from: [PRODUCTION_STATUS.DEMAND_FORECAST], to: PRODUCTION_STATUS.PRODUCTION_ORDER },
      confirm: { name: "confirm", label: "Confirm Production Order", from: [MFG_KERNEL_STATE.DRAFT, PRODUCTION_STATUS.DEMAND_FORECAST], to: MFG_KERNEL_STATE.CONFIRMED, effects: confirmMfgOrderEffects },
      release: { name: "release", label: "Release to Shop Floor", from: [MFG_KERNEL_STATE.CONFIRMED], to: MFG_KERNEL_STATE.RELEASED, effects: releaseMfgOrderEffects },
      start: { name: "start", label: "Start Execution", from: [MFG_KERNEL_STATE.RELEASED], to: MFG_KERNEL_STATE.IN_PROGRESS },
      complete_production: { name: "complete_production", label: "Mark Production Done", from: [MFG_KERNEL_STATE.IN_PROGRESS, MFG_KERNEL_STATE.RELEASED], to: MFG_KERNEL_STATE.DONE },
      close: { name: "close", label: "Close Production Order", from: [MFG_KERNEL_STATE.DONE], to: MFG_KERNEL_STATE.CLOSED },
      reserve_material: { name: "reserve_material", label: "Reserve materials", from: [PRODUCTION_STATUS.PRODUCTION_ORDER], to: PRODUCTION_STATUS.MATERIAL_RESERVED },
      issue_material: { name: "issue_material", label: "Issue materials", from: [PRODUCTION_STATUS.MATERIAL_RESERVED], to: PRODUCTION_STATUS.MATERIAL_ISSUED },
      start_production: { name: "start_production", label: "Start production", from: [PRODUCTION_STATUS.MATERIAL_ISSUED, PRODUCTION_STATUS.REWORK], to: PRODUCTION_STATUS.IN_PRODUCTION },
      submit_qc: { name: "submit_qc", label: "Submit QC", from: [PRODUCTION_STATUS.IN_PRODUCTION], to: PRODUCTION_STATUS.QC_PENDING },
      pass_qc: { name: "pass_qc", label: "Pass QC", from: [PRODUCTION_STATUS.QC_PENDING], to: PRODUCTION_STATUS.QC_PASSED },
      fail_qc: { name: "fail_qc", label: "Fail QC", from: [PRODUCTION_STATUS.QC_PENDING], to: PRODUCTION_STATUS.QC_FAILED, requireReason: true },
      rework: { name: "rework", label: "Rework", from: [PRODUCTION_STATUS.QC_FAILED], to: PRODUCTION_STATUS.REWORK },
      finish: { name: "finish", label: "Finish production", from: [PRODUCTION_STATUS.QC_PASSED], to: PRODUCTION_STATUS.FINISHED },
      cancel: {
        name: "cancel",
        label: "Cancel",
        from: [
          MFG_KERNEL_STATE.DRAFT,
          MFG_KERNEL_STATE.CONFIRMED,
          MFG_KERNEL_STATE.RELEASED,
          PRODUCTION_STATUS.DEMAND_FORECAST,
          PRODUCTION_STATUS.PRODUCTION_ORDER,
          PRODUCTION_STATUS.MATERIAL_RESERVED,
          PRODUCTION_STATUS.MATERIAL_ISSUED,
          PRODUCTION_STATUS.IN_PRODUCTION,
          PRODUCTION_STATUS.QC_FAILED,
          PRODUCTION_STATUS.REWORK,
        ],
        to: PRODUCTION_STATUS.CANCELLED,
      },
    },
  });

  // 9. hr.payroll_run
  const payrollPostedEvent: NonNullable<TransitionDef["outboxEvent"]> = {
    eventKey: "hr.payroll.posted",
    buildPayload: (ctx) => ({
      version: 1,
      documentId: String(ctx.doc._id),
      documentNumber: ctx.doc.payrollCode,
      status: ctx.toState,
      previousStatus: ctx.previousState,
      occurredAt: new Date().toISOString(),
    }),
  };
  registerDocType({
    type: "hr.payroll_run",
    model: Payroll,
    statusField: "status",
    initialState: PAYROLL_STATUS.DRAFT,
    states: PAYROLL_ALL_STATUS_VALUES,
    roles: HR_PAYROLL_ROLES,
    editableFields: ["payrollCode", "payrollPeriod", "departmentId", "scope", "assumePresent", "kernelMode", "lineItems", "totals", "notes"],
    immutableStates: [
      PAYROLL_STATUS.APPROVED,
      PAYROLL_STATUS.DISBURSED,
      PAYROLL_STATUS.POSTED_TO_GL,
      PAYROLL_KERNEL_STATE.FINALISED,
      PAYROLL_KERNEL_STATE.PAID,
      PAYROLL_STATUS.CANCELLED,
    ],
    getDocNumber: (d) => (d.payrollCode ? String(d.payrollCode) : undefined),
    defaultPeriodCheck: { checkFiscalYear: true, getDate: (d) => d.payrollPeriod?.endDate },
    beforeCreate: async (input, ctx) => {
      const next: Record<string, unknown> = { ...input, payrollPeriod: payrollMonthPeriod(input.payrollPeriod) };
      if (next.kernelMode === undefined && (await isKernelHrEnabled(ctx.tenantId, ctx.session))) next.kernelMode = true;
      await assertNoActivePayrollRun(ctx.tenantId, next, ctx.session);
      return next;
    },
    beforePatch: async (patch, existing, ctx) => {
      if (!("payrollPeriod" in patch) && !("departmentId" in patch)) return patch;
      const next = {
        ...patch,
        ...("payrollPeriod" in patch ? { payrollPeriod: payrollMonthPeriod({ ...existing.payrollPeriod, ...(patch.payrollPeriod as object) }) } : {}),
      };
      await assertNoActivePayrollRun(ctx.tenantId, { ...existing, ...next }, ctx.session);
      return next;
    },
    transitions: {
      lock_attendance: {
        name: "lock_attendance",
        label: "Lock attendance",
        from: [PAYROLL_STATUS.DRAFT],
        to: PAYROLL_STATUS.ATTENDANCE_LOCKED,
        effects: async (ctx) => {
          if (ctx.doc.kernelMode || (await isKernelHrEnabled(ctx.tenantId, ctx.session))) {
            throw new KernelError("INVALID_TRANSITION", "Use lock_inputs on kernel payroll runs.", { subCode: "KERNEL_MODE_REQUIRED" });
          }
          return {};
        },
      },
      lock_inputs: {
        name: "lock_inputs",
        label: "Lock attendance & inputs",
        from: [PAYROLL_KERNEL_STATE.DRAFT],
        to: PAYROLL_KERNEL_STATE.INPUTS_LOCKED,
        guard: (ctx) => assertNoActivePayrollRun(ctx.tenantId, ctx.doc, ctx.session),
        effects: payrollEffects(lockInputsPayrollEffects),
      },
      compute: {
        name: "compute",
        label: "Compute payroll",
        from: [PAYROLL_STATUS.ATTENDANCE_LOCKED, PAYROLL_KERNEL_STATE.INPUTS_LOCKED],
        to: PAYROLL_STATUS.COMPUTED,
        effects: payrollEffects(async (ctx) => {
          if (!ctx.doc.kernelMode && !(await isKernelHrEnabled(ctx.tenantId, ctx.session))) {
            return {};
          }
          return computePayrollRunEffects(ctx);
        }),
        outboxEvent: {
          eventKey: "hr.payroll.computed",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            documentNumber: ctx.doc.payrollCode,
            status: ctx.toState,
            previousStatus: ctx.previousState,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      review: {
        name: "review",
        label: "Review",
        from: [PAYROLL_STATUS.COMPUTED],
        to: PAYROLL_STATUS.REVIEWED,
        effects: async (ctx) => {
          if (ctx.doc.kernelMode || (await isKernelHrEnabled(ctx.tenantId, ctx.session))) {
            throw new KernelError("INVALID_TRANSITION", "Kernel payroll runs skip legacy review; use approve.", { subCode: "KERNEL_MODE_REQUIRED" });
          }
          return {};
        },
      },
      approve: {
        name: "approve",
        label: "Approve",
        from: [PAYROLL_STATUS.REVIEWED, PAYROLL_KERNEL_STATE.COMPUTED],
        to: PAYROLL_STATUS.APPROVED,
        sod: {
          notSameActorAs: ["create", "compute", "review", "lock_inputs"],
          soleUserNotice: "You are the only active user, so you approved your own payroll run. This is recorded in the audit log.",
        },
        periodCheck: { module: "accountant", checkFiscalYear: true, getDate: (d) => d.payrollPeriod?.endDate },
        // Approval posts the payroll journal. An HR approver may not post, so that run stays approved until finance finalises it.
        effects: payrollEffects(async (ctx) => {
          const kernelRun = ctx.doc.kernelMode || (await isKernelHrEnabled(ctx.tenantId, ctx.session));
          if (!kernelRun || (ctx.actor.kind !== "system" && !PAYROLL_PAYOUT_ROLES.includes(ctx.actor.role ?? ""))) return {};
          return { ...(await finalisePayrollRunEffects(ctx)), __toState: PAYROLL_KERNEL_STATE.FINALISED };
        }),
        outboxEvent: { ...payrollPostedEvent, when: (ctx) => ctx.toState === PAYROLL_KERNEL_STATE.FINALISED },
      },
      finalise: {
        name: "finalise",
        label: "Finalise & Post Payroll Journal",
        from: [PAYROLL_KERNEL_STATE.APPROVED],
        to: PAYROLL_KERNEL_STATE.FINALISED,
        roles: PAYROLL_PAYOUT_ROLES,
        periodCheck: { module: "accountant", checkFiscalYear: true, getDate: (d) => d.payrollPeriod?.endDate },
        effects: payrollEffects(finalisePayrollRunEffects),
        outboxEvent: payrollPostedEvent,
      },
      mark_paid: {
        name: "mark_paid",
        label: "Mark Paid (Bank Confirmation)",
        from: [PAYROLL_KERNEL_STATE.FINALISED],
        to: PAYROLL_KERNEL_STATE.PAID,
        roles: PAYROLL_PAYOUT_ROLES,
        checkpoint: "always",
        effects: payrollEffects(markPayrollPaidEffects),
        outboxEvent: {
          eventKey: "hr.payroll.paid",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            documentNumber: ctx.doc.payrollCode,
            status: ctx.toState,
            previousStatus: ctx.previousState,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      reject: { name: "reject", label: "Reject", from: [PAYROLL_STATUS.REVIEWED, PAYROLL_KERNEL_STATE.COMPUTED], to: PAYROLL_STATUS.REJECTED, requireReason: true },
      reopen: {
        name: "reopen",
        label: "Reopen",
        from: [PAYROLL_STATUS.REJECTED],
        to: PAYROLL_STATUS.DRAFT,
        guard: (ctx) => assertNoActivePayrollRun(ctx.tenantId, ctx.doc, ctx.session),
      },
      disburse: {
        name: "disburse",
        label: "Disburse",
        from: [PAYROLL_STATUS.APPROVED],
        to: PAYROLL_STATUS.DISBURSED,
        roles: PAYROLL_PAYOUT_ROLES,
        checkpoint: "always",
        effects: async (ctx) => {
          if (ctx.doc.kernelMode || (await isKernelHrEnabled(ctx.tenantId, ctx.session))) {
            throw new KernelError("INVALID_TRANSITION", "Use finalise then mark_paid on kernel payroll runs.", { subCode: "KERNEL_MODE_REQUIRED" });
          }
          return {};
        },
      },
      post_to_gl: {
        name: "post_to_gl",
        label: "Post to GL",
        from: [PAYROLL_STATUS.DISBURSED],
        to: PAYROLL_STATUS.POSTED_TO_GL,
        roles: PAYROLL_PAYOUT_ROLES,
        effects: async (ctx) => {
          if (ctx.doc.kernelMode || (await isKernelHrEnabled(ctx.tenantId, ctx.session))) {
            throw new KernelError("INVALID_TRANSITION", "Use finalise then mark_paid on kernel payroll runs.", { subCode: "KERNEL_MODE_REQUIRED" });
          }
          return {};
        },
      },
      cancel: {
        name: "cancel",
        label: "Cancel",
        from: [PAYROLL_STATUS.DRAFT, PAYROLL_STATUS.ATTENDANCE_LOCKED, PAYROLL_KERNEL_STATE.INPUTS_LOCKED, PAYROLL_STATUS.COMPUTED],
        to: PAYROLL_STATUS.CANCELLED,
      },
    },
  });

  // 10. crm.opportunity (CRM-02)
  registerDocType({
    type: "crm.opportunity",
    model: CrmOpportunity,
    statusField: "stage",
    initialState: "Prospecting",
    states: [
      "Prospecting",
      "Discovery",
      "Requirement Gathering",
      "Solution Fit",
      "Proposal Sent",
      "Negotiation",
      "Approval",
      "Closed Won",
      "Closed Lost",
    ],
    editableFields: ["deal_name", "amount", "probability", "expected_close_date", "next_action", "notes", "partyId", "winProbabilityComputed", "is_at_risk", "risk_level"],
    immutableStates: ["Closed Won", "Closed Lost"],
    getDocNumber: (d) => (d.deal_name ? String(d.deal_name) : undefined),
    transitions: {
      advance_stage: {
        name: "advance_stage",
        label: "Advance Stage",
        from: ["Prospecting", "Discovery", "Requirement Gathering", "Solution Fit", "Proposal Sent", "Negotiation", "Approval"],
        to: "Proposal Sent",
        effects: async (ctx) => {
          const openStages = [
            "Prospecting",
            "Discovery",
            "Requirement Gathering",
            "Solution Fit",
            "Proposal Sent",
            "Negotiation",
            "Approval",
          ];
          const requested = ctx.payload?.toStage !== undefined ? String(ctx.payload.toStage) : undefined;
          if (requested === "Closed Won" || requested === "Closed Lost") {
            throw new KernelError("GUARD_FAILED", 'Use the "win" or "lose" action to close an opportunity.', { subCode: "USE_WIN_OR_LOSE_ACTION" });
          }
          if (requested !== undefined && !openStages.includes(requested)) {
            throw new KernelError("GUARD_FAILED", `Invalid opportunity stage "${requested}".`, { subCode: "INVALID_STAGE" });
          }
          return {
            stage_entered_at: new Date(),
            ...(requested ? { stage: requested } : {}),
          };
        },
      },
      win: {
        name: "win",
        label: "Mark Closed Won",
        from: ["Prospecting", "Discovery", "Requirement Gathering", "Solution Fit", "Proposal Sent", "Negotiation", "Approval"],
        to: "Closed Won",
        effects: winCrmOpportunityEffects,
        outboxEvent: {
          eventKey: "crm.opportunity.won",
          buildPayload: (ctx) => ({
            version: 1,
            documentId: String(ctx.doc._id),
            documentNumber: ctx.doc.deal_name ? String(ctx.doc.deal_name) : String(ctx.doc._id),
            status: ctx.toState,
            previousStatus: ctx.previousState,
            occurredAt: new Date().toISOString(),
          }),
        },
      },
      lose: { name: "lose", label: "Mark Closed Lost", from: ["Prospecting", "Discovery", "Requirement Gathering", "Solution Fit", "Proposal Sent", "Negotiation", "Approval"], to: "Closed Lost", requireReason: true, effects: async (ctx) => ({ probability: 0, loss_reason: String(ctx.reason ?? "") }) },
      reopen: { name: "reopen", label: "Reopen Opportunity", from: ["Closed Lost"], to: "Negotiation" },
    },
  });

  // 11. crm.case (CRM-03)
  registerDocType({
    type: "crm.case",
    model: CrmCase,
    statusField: "status",
    initialState: "New",
    states: ["New", "Open", "In Progress", "Waiting on Customer", "Waiting on Internal Team", "Resolved", "Closed", "Reopened"],
    editableFields: ["title", "description", "category", "subcategory", "severity", "owner_id", "partyId", "invoiceId", "deliveryId", "resolution_summary"],
    immutableStates: ["Closed"],
    getDocNumber: (d) => (d.case_number ? String(d.case_number) : undefined),
    transitions: {
      triage: {
        name: "triage",
        label: "Triage Case",
        from: ["New", "Reopened"],
        to: "Open",
        effects: async (ctx) => ({
          ...(ctx.payload?.category ? { category: String(ctx.payload.category) } : {}),
          ...(ctx.payload?.severity ? { severity: String(ctx.payload.severity) } : {}),
        }),
      },
      start_work: { name: "start_work", label: "Start Investigation", from: ["Open", "Reopened"], to: "In Progress" },
      wait_customer: {
        name: "wait_customer",
        label: "Wait on Customer (Pause SLA)",
        from: ["Open", "In Progress"],
        to: "Waiting on Customer",
        effects: async () => ({ lastPausedAt: new Date() }),
      },
      resume_work: {
        name: "resume_work",
        label: "Resume SLA Work",
        from: ["Waiting on Customer"],
        to: "In Progress",
        effects: async (ctx) => {
          const pausedAt = ctx.doc.lastPausedAt ? new Date(ctx.doc.lastPausedAt).getTime() : 0;
          const deltaMs = pausedAt > 0 ? Math.max(0, Date.now() - pausedAt) : 0;
          const prevTarget = ctx.doc.sla_target_at ? new Date(ctx.doc.sla_target_at).getTime() : Date.now();
          return {
            slaPausedTotalMs: Number(ctx.doc.slaPausedTotalMs || 0) + deltaMs,
            sla_target_at: new Date(prevTarget + deltaMs),
            lastPausedAt: null,
          };
        },
      },
      resolve: {
        name: "resolve",
        label: "Resolve Case",
        from: ["New", "Open", "In Progress", "Waiting on Customer", "Waiting on Internal Team", "Reopened"],
        to: "Resolved",
        effects: async (ctx) => ({ resolution_summary: String(ctx.payload?.resolution_summary ?? ctx.reason ?? "Resolved") }),
      },
      close: { name: "close", label: "Close Case", from: ["Resolved"], to: "Closed" },
      reopen: { name: "reopen", label: "Reopen Case", from: ["Resolved", "Closed"], to: "Reopened" },
    },
  });

  // 12. crm.contract (CRM-06)
  registerDocType({
    type: "crm.contract",
    model: CrmContract,
    statusField: "status",
    initialState: "Draft",
    states: ["Draft", "Pending Signature", "Active", "Renewal Due", "Expiring", "Renewed", "Expired", "Cancelled"],
    editableFields: ["terms", "notes", "auto_renew", "renewal_date", "partyId"],
    immutableStates: ["Expired", "Cancelled"],
    getDocNumber: (d) => (d.contract_number ? String(d.contract_number) : undefined),
    transitions: {
      submit_signature: { name: "submit_signature", label: "Send for Signature", from: ["Draft"], to: "Pending Signature" },
      activate: { name: "activate", label: "Activate Contract", from: ["Pending Signature"], to: "Active" },
      mark_renewal_due: { name: "mark_renewal_due", label: "Mark Renewal Due", from: ["Active"], to: "Renewal Due" },
      renew: { name: "renew", label: "Renew Contract", from: ["Active", "Renewal Due", "Expiring"], to: "Renewed" },
      expire: { name: "expire", label: "Expire", from: ["Active", "Renewal Due", "Expiring"], to: "Expired" },
      cancel: { name: "cancel", label: "Cancel", from: ["Draft", "Pending Signature", "Active"], to: "Cancelled" },
    },
  });

  // 13. logistics.shipment (LOG-02/03)
  registerDocType({
    type: "logistics.shipment",
    model: LogisticsShipment,
    statusField: "state",
    initialState: "draft",
    states: LOGISTICS_SHIPMENT_STATES,
    editableFields: ["mode", "direction", "carrierPartyId", "customerPartyId", "transferId", "origin", "destination", "awbNumber", "ewayBillNo", "ewayBillValidTo", "estimatedDelivery", "goodsValueMinor", "freightAmountMinor", "gstMinor", "hsCodes", "dims"],
    immutableStates: ["delivered", "cancelled"],
    getDocNumber: (d) => (d.shipmentNumber ? String(d.shipmentNumber) : undefined),
    transitions: {
      book: { name: "book", label: "Book Carrier", from: ["draft"], to: "booked", roles: ["master-admin", "admin", "manager", "inventory", "warehouse"] },
      dispatch: {
        name: "dispatch",
        label: "Dispatch Shipment",
        from: ["draft", "booked"],
        to: "in_transit",
        roles: ["master-admin", "admin", "manager", "inventory", "warehouse"],
        effects: async (ctx) => ({ dispatchedAt: ctx.payload?.at ? new Date(String(ctx.payload.at)) : new Date() }),
      },
      hold_customs: { name: "hold_customs", label: "Hold at Customs", from: ["in_transit"], to: "customs_hold", roles: ["master-admin", "admin", "manager", "inventory", "warehouse"] },
      clear_customs: { name: "clear_customs", label: "Clear Customs", from: ["customs_hold", "in_transit"], to: "cleared", roles: ["master-admin", "admin", "manager", "inventory", "warehouse"] },
      out_for_delivery: { name: "out_for_delivery", label: "Out for Delivery", from: ["in_transit", "cleared"], to: "out_for_delivery", roles: ["master-admin", "admin", "manager", "inventory", "warehouse"] },
      deliver: {
        name: "deliver",
        label: "Mark Delivered",
        from: ["in_transit", "cleared", "out_for_delivery"],
        to: "delivered",
        roles: ["master-admin", "admin", "manager", "inventory", "warehouse"],
        effects: async (ctx) => ({ deliveredAt: ctx.payload?.at ? new Date(String(ctx.payload.at)) : new Date() }),
      },
      cancel: { name: "cancel", label: "Cancel Shipment", from: ["draft", "booked"], to: "cancelled", roles: ["master-admin", "admin", "manager", "inventory"] },
    },
  });

  // 14. logistics.customs_entry (LOG-05)
  registerDocType({
    type: "logistics.customs_entry",
    model: CustomsEntry,
    statusField: "state",
    initialState: "draft",
    states: CUSTOMS_ENTRY_STATES,
    editableFields: ["customsOffice", "portCode", "country", "customsAuthorityPartyId", "transferId", "shipmentId", "items", "dims"],
    immutableStates: ["cleared", "rejected"],
    getDocNumber: (d) => (d.entryNumber ? String(d.entryNumber) : undefined),
    transitions: {
      assess: {
        name: "assess",
        label: "Assess Customs Duty",
        from: ["draft"],
        to: "assessed",
        roles: ["master-admin", "admin", "manager", "finance", "accountant", "inventory"],
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Use POST /api/v2/logistics/customs/:id/assess so duty posts to the ledger atomically.", { subCode: "USE_POSTING_API" });
        },
        effects: async () => ({ assessedAt: new Date() }),
      },
      pay: {
        name: "pay",
        label: "Pay Duty Challan",
        from: ["assessed"],
        to: "paid",
        roles: ["master-admin", "admin", "manager", "finance", "accountant"],
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Use POST /api/v2/logistics/customs/:id/assess with action \"pay\" so the payment posts atomically.", { subCode: "USE_POSTING_API" });
        },
        effects: async () => ({ paidAt: new Date() }),
      },
      clear: { name: "clear", label: "Out of Charge / Clear", from: ["paid"], to: "cleared", roles: ["master-admin", "admin", "manager", "inventory", "accountant"], effects: async () => ({ clearedAt: new Date() }) },
      reject: { name: "reject", label: "Reject Declaration", from: ["draft", "assessed"], to: "rejected", roles: ["master-admin", "admin", "manager", "accountant"], requireReason: true },
    },
  });

  // 15. projects.task (PRJ-01)
  registerDocType({
    type: "projects.task",
    model: ProjectTask,
    statusField: "state",
    initialState: "todo",
    states: PROJECT_TASK_STATES,
    editableFields: ["title", "description", "assigneeUserId", "plannedHours", "loggedHours", "plannedStart", "plannedEnd", "percentDone", "dependsOnTaskIds"],
    immutableStates: ["done", "cancelled"],
    getDocNumber: (d) => (d.title ? String(d.title) : undefined),
    transitions: {
      start: { name: "start", label: "Start Task", from: ["todo", "blocked"], to: "in_progress", roles: ["master-admin", "admin", "manager", "project", "employee"] },
      submit_review: { name: "submit_review", label: "Send to Review", from: ["in_progress"], to: "review", roles: ["master-admin", "admin", "manager", "project", "employee"] },
      block: { name: "block", label: "Mark Blocked", from: ["todo", "in_progress"], to: "blocked", roles: ["master-admin", "admin", "manager", "project", "employee"] },
      complete: { name: "complete", label: "Complete Task", from: ["todo", "in_progress", "review"], to: "done", roles: ["master-admin", "admin", "manager", "project"], effects: async () => ({ percentDone: 100, actualEnd: new Date() }) },
      cancel: { name: "cancel", label: "Cancel Task", from: ["todo", "in_progress", "blocked"], to: "cancelled", roles: ["master-admin", "admin", "manager", "project"] },
    },
  });

  // 16. projects.milestone (PRJ-04)
  registerDocType({
    type: "projects.milestone",
    model: ProjectMilestone,
    statusField: "state",
    initialState: "planned",
    states: PROJECT_MILESTONE_STATES,
    editableFields: ["title", "sequence", "percentWeight", "amountMinor", "taxRate", "dueDate"],
    immutableStates: ["paid"],
    getDocNumber: (d) => (d.title ? String(d.title) : undefined),
    transitions: {
      mark_due: { name: "mark_due", label: "Mark Due", from: ["planned"], to: "due", roles: ["master-admin", "admin", "manager", "finance", "accountant", "project"] },
      accept: { name: "accept", label: "Accept Milestone", from: ["planned", "due"], to: "accepted", roles: ["master-admin", "admin", "manager", "finance", "accountant"], effects: async (ctx) => ({ acceptedAt: new Date(), acceptedBy: ctx.actor.id }) },
      bill: {
        name: "bill",
        label: "Bill Milestone",
        from: ["accepted"],
        to: "billed",
        roles: ["master-admin", "admin", "manager", "finance", "accountant"],
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Use POST /api/v2/projects/milestones/:id/bill so the invoice and ledger post atomically.", { subCode: "USE_POSTING_API" });
        },
      },
      mark_paid: { name: "mark_paid", label: "Mark Paid", from: ["billed"], to: "paid", roles: ["master-admin", "admin", "manager", "finance", "accountant"] },
    },
  });

  // 17. projects.timesheet (PRJ-02)
  registerDocType({
    type: "projects.timesheet",
    model: Timesheet,
    statusField: "state",
    initialState: "draft",
    states: TIMESHEET_STATES,
    editableFields: ["taskId", "entries", "totalHours", "billableHours"],
    immutableStates: ["posted"],
    getDocNumber: (d) => (d.timesheetNumber ? String(d.timesheetNumber) : undefined),
    transitions: {
      submit: { name: "submit", label: "Submit Timesheet", from: ["draft"], to: "submitted", roles: ["master-admin", "admin", "manager", "project", "employee"] },
      approve: {
        name: "approve",
        label: "Approve Timesheet",
        from: ["submitted"],
        to: "approved",
        roles: ["master-admin", "admin", "manager", "accountant"],
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Use POST /api/v2/projects/timesheets/:id/approve so approval, SoD, and ledger posting run atomically.", { subCode: "USE_POSTING_API" });
        },
        effects: async (ctx) => ({ approvedAt: new Date(), approvedBy: ctx.actor.id }),
      },
      post: {
        name: "post",
        label: "Post Cost to Project",
        from: ["approved"],
        to: "posted",
        roles: ["master-admin", "admin", "manager", "accountant"],
        guard: () => {
          throw new KernelError("GUARD_FAILED", "Use POST /api/v2/projects/timesheets/:id/approve so labour cost posts atomically.", { subCode: "USE_POSTING_API" });
        },
      },
      reject: { name: "reject", label: "Reject Timesheet", from: ["submitted"], to: "rejected", roles: ["master-admin", "admin", "manager", "accountant"], requireReason: true },
    },
  });
}

