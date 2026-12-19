import mongoose from "mongoose";
import CrmAccount from "@/models/crm/Account";
import Employee from "@/models/hr/Employee";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import Project from "@/models/shared/Project";
import { appendAudit } from "@/lib/audit/chain";
import { CommandError } from "@/lib/commands/errors";
import { registerCommand } from "@/lib/commands/registry";
import type { CommandDefinition, DraftResult, MasterSnapshot, ResolvedCommand } from "@/lib/commands/types";
import { CROSS_MODULE_META } from "./crossModuleMetadata";
import { createDocument } from "@/lib/kernel";
import { applyLeaveDecision } from "@/lib/hr/attendanceAndLeave";
import { createLogisticsShipment } from "@/lib/logistics/logisticsKernel";
import { resolveEmployeeHourlyRateMinor } from "@/lib/projects/projectsKernel";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { createSalesQuote } from "@/lib/sales/createQuote";

/**
 * PRD §70 / Cross-module AI-native §9.2 (`AGT-13..16`):
 * Real Stage 7 Describe & Approve command builders & transactional executors across:
 * Sales, Procurement, Inventory, Manufacturing, HR, CRM, Logistics, and Projects.
 */

function parseQty(raw: unknown, fallback = 0): number {
  const m = String(raw ?? "").match(/\d+(?:\.\d+)?/);
  const n = m ? Number(m[0]) : fallback;
  return Number.isFinite(n) ? n : fallback;
}

function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toKernelActor(actor: { id: string; name?: string; role: string; permissions?: string[] }) {
  return {
    kind: "user" as const,
    id: actor.id,
    name: actor.name,
    role: actor.role,
    permissions: actor.permissions,
  };
}

async function resolveItemByName(tenantId: string, rawItem: string) {
  const clean = rawItem.trim();
  if (!clean) throw new CommandError("UNRESOLVED_SLOTS", 422, "Item name or code is required.");
  const rx = new RegExp(`^${escapeRx(clean)}$`, "i");
  const exact = await ItemMaster.findOne({ tenantId, $or: [{ code: rx }, { name: rx }, { nameNorm: clean.toLowerCase() }] }).lean<any>();
  if (exact) return exact;
  const partial = await ItemMaster.find({ tenantId, name: new RegExp(escapeRx(clean), "i") }).limit(3).lean<Array<any>>();
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new CommandError("AMBIGUOUS_ENTITY", 422, `Multiple items match "${clean}": ${partial.map((i) => i.name).join(", ")}.`);
  }
  throw new CommandError("ENTITY_NOT_FOUND", 404, `No ItemMaster found matching "${clean}".`);
}

async function resolveEmployeeByName(tenantId: string, rawEmp: string) {
  const clean = rawEmp.trim();
  if (!clean) throw new CommandError("UNRESOLVED_SLOTS", 422, "Employee name or code is required.");
  const rx = new RegExp(escapeRx(clean), "i");
  const exact = await Employee.findOne({ tenantId, $or: [{ employeeCode: new RegExp(`^${escapeRx(clean)}$`, "i") }, { email: clean.toLowerCase() }] }).lean<any>();
  if (exact) return exact;
  const all = await Employee.find({ tenantId, status: { $ne: "terminated" } })
    .select("_id employeeCode firstName lastName email")
    .lean<Array<{ _id: unknown; employeeCode?: string; firstName: string; lastName: string; email?: string }>>();
  const hits = all.filter((e) => {
    const full = `${e.firstName ?? ""} ${e.lastName ?? ""}`.trim();
    return rx.test(full) || rx.test(String(e.employeeCode ?? ""));
  });
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    throw new CommandError("AMBIGUOUS_ENTITY", 422, `Multiple employees match "${clean}": ${hits.map((h) => `${h.firstName} ${h.lastName}`).join(", ")}.`);
  }
  throw new CommandError("ENTITY_NOT_FOUND", 404, `No employee matching "${clean}".`);
}

export const salesQuoteCreate: CommandDefinition = {
  ...CROSS_MODULE_META["sales.quote.create"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const partyId = resolved.slots.party?.targetId;
    const partyLabel = String(resolved.slots.party?.label ?? "");
    const itemDesc = String(resolved.slots.item?.value ?? resolved.slots.item?.rawText ?? "").trim();
    const qty = Math.max(1, parseQty(resolved.slots.quantity?.value, 1));
    const amountMinor = Number(resolved.slots.amount?.value ?? 0);
    if (!partyId || !itemDesc || amountMinor <= 0) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Customer, item description, and quote amount are required.");
    }
    const unitPriceMajor = Number((amountMinor / 100 / qty).toFixed(2));
    const quoteDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));

    return {
      draft: { partyId, partyLabel, itemDesc, qty, amountMinor, unitPriceMajor, quoteDate },
      checks: [{ code: "SALES_DRAFT_ONLY", severity: "info", message: `Creates a Draft SalesQuotation for ${partyLabel}.` }],
      subject: { type: "sales.quote", id: partyId, label: `Quote ₹${(amountMinor / 100).toLocaleString("en-IN")} to ${partyLabel} (${itemDesc})` },
      amountMinor,
      undoPlan: { undoClass: "U2", action: "cancel_draft_quote", docType: "sales.quote" },
      async executePost({ tenantId, actor, session }) {
        let cust = await Customer.findOne({ tenantId, $or: [{ partyId }, { "header.name": partyLabel }] }).session(session ?? null).lean<{ _id: unknown } | null>();
        if (!cust) {
          const p = await Party.findOne({ _id: partyId, tenantId }).session(session ?? null).lean<{ displayName?: string; legalName?: string } | null>();
          const name = p?.displayName || p?.legalName || partyLabel;
          const [created] = await Customer.create(
            [{ tenantId, partyId, header: { name, displayName: name, is_company: true }, createdBy: mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : undefined }],
            { session: session ?? null },
          );
          cust = { _id: created._id };
        }
        const quote = await createSalesQuote(tenantId, actor.id, {
          customerId: String(cust._id),
          quoteDate,
          lineItems: [{ name: itemDesc, qty, unitPrice: unitPriceMajor, discount: 0, discountMode: "percent", taxRate: 0 }],
          status: "draft",
        }, undefined, session ?? null);
        return { docType: "sales.quote", docId: String(quote._id), summary: { quoteNumber: quote.quoteNumber } };
      },
    };
  },
};

export const procRequisitionCreate: CommandDefinition = {
  ...CROSS_MODULE_META["proc.requisition.create"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const itemDesc = String(resolved.slots.item?.value ?? resolved.slots.item?.rawText ?? "").trim();
    const qty = parseQty(resolved.slots.quantity?.value, 0);
    if (!itemDesc || qty <= 0) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Item and positive quantity are required for a requisition.");
    }
    const estMinor = resolved.slots.amount?.value ? Number(resolved.slots.amount.value) : undefined;
    const neededBy = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const itemDoc = await ItemMaster.findOne({ tenantId: snap.tenantId, name: new RegExp(escapeRx(itemDesc), "i") }).lean<{ _id: unknown } | null>();

    return {
      draft: { itemDesc, itemId: itemDoc?._id ? String(itemDoc._id) : undefined, qty, neededBy, estMinor },
      checks: [{ code: "PRC_KERNEL_DRAFT", severity: "info", message: `Drafts purchase requisition for ${qty} x ${itemDesc}.` }],
      subject: { type: "purchase.requisition", id: itemDesc, label: `Requisition ${qty} × ${itemDesc}` },
      ...(estMinor ? { amountMinor: estMinor } : {}),
      undoPlan: { undoClass: "U2", action: "cancel_kernel_doc", docType: "purchase.requisition" },
      async executePost({ tenantId, actor, session }) {
        const res = await createDocument({
          tenantId,
          docType: "purchase.requisition",
          actor: toKernelActor(actor),
          session,
          data: {
            source: "user",
            lines: [
              {
                ...(itemDoc?._id ? { itemId: itemDoc._id } : {}),
                description: itemDesc,
                qty,
                uom: "PCS",
                neededBy: new Date(`${neededBy}T00:00:00.000Z`),
                ...(estMinor ? { estUnitPriceMinor: Math.round(estMinor / qty) } : {}),
              },
            ],
          },
        });
        return { docType: "purchase.requisition", docId: String((res.doc as any)._id) };
      },
    };
  },
};

export const invStockTransfer: CommandDefinition = {
  ...CROSS_MODULE_META["inv.stock.transfer"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const rawItem = String(resolved.slots.item?.value ?? resolved.slots.item?.rawText ?? "").trim();
    const qty = parseQty(resolved.slots.quantity?.value, 0);
    if (!rawItem || qty <= 0) throw new CommandError("UNRESOLVED_SLOTS", 422, "Item and positive quantity are required.");
    const item = await resolveItemByName(snap.tenantId, rawItem);

    return {
      draft: { itemId: String(item._id), itemCode: item.code, itemName: item.name, qty, operation: "internal" },
      checks: [{ code: "INV_DRAFT_TRANSFER", severity: "info", message: `Drafts internal inventory transfer of ${qty} ${item.name} via kernel.` }],
      subject: { type: "inventory.transfer", id: String(item._id), label: `Stock transfer ${qty} × ${item.name}` },
      undoPlan: { undoClass: "U2", action: "cancel_kernel_doc", docType: "inventory.transfer" },
      async executePost({ tenantId, actor, session }) {
        const res = await createDocument({
          tenantId,
          docType: "inventory.transfer",
          actor: toKernelActor(actor),
          session,
          data: {
            operation: "internal",
            lines: [{ itemId: item._id, itemCode: item.code, itemName: item.name, uom: typeof item.uom === "string" ? item.uom : (item.uom?.base || "PCS"), qtyDemand: qty }],
          },
        });
        return { docType: "inventory.transfer", docId: String((res.doc as any)._id) };
      },
    };
  },
};

export const mfgOrderCreate: CommandDefinition = {
  ...CROSS_MODULE_META["mfg.order.create"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const rawItem = String(resolved.slots.item?.value ?? resolved.slots.item?.rawText ?? "").trim();
    const qty = parseQty(resolved.slots.quantity?.value, 0);
    if (!rawItem || qty <= 0) throw new CommandError("UNRESOLVED_SLOTS", 422, "Finished item and positive quantity are required.");
    const item = await resolveItemByName(snap.tenantId, rawItem);
    const scheduledDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));

    return {
      draft: { itemId: String(item._id), itemName: item.name, qty, scheduledDate },
      checks: [{ code: "MFG_KERNEL_DRAFT", severity: "info", message: `Drafts Manufacturing Order for ${qty} × ${item.name}.` }],
      subject: { type: "mfg.production_order", id: String(item._id), label: `Produce ${qty} × ${item.name}` },
      undoPlan: { undoClass: "U2", action: "cancel_kernel_doc", docType: "mfg.production_order" },
      async executePost({ tenantId, actor, session }) {
        const res = await createDocument({
          tenantId,
          docType: "mfg.production_order",
          actor: toKernelActor(actor),
          session,
          data: {
            kernelMode: true,
            itemId: item._id,
            header: {
              productId: item._id,
              quantity: qty,
              uom: typeof item.uom === "string" ? item.uom : (item.uom?.base || "PCS"),
              responsibleId: mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : new mongoose.Types.ObjectId(),
              scheduledStartDate: new Date(`${scheduledDate}T00:00:00.000Z`),
            },
          },
        });
        return { docType: "mfg.production_order", docId: String((res.doc as any)._id) };
      },
    };
  },
};

export const hrLeaveDecide: CommandDefinition = {
  ...CROSS_MODULE_META["hr.leave.decide"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const empRaw = String(resolved.slots.employee?.value ?? resolved.slots.employee?.rawText ?? "").trim();
    const decRaw = String(resolved.slots.decision?.value ?? resolved.slots.decision?.rawText ?? "").toLowerCase();
    const decision: "approve" | "reject" = decRaw.includes("reject") ? "reject" : "approve";
    const emp = await resolveEmployeeByName(snap.tenantId, empRaw);
    const pending = await LeaveRequest.findOne({ tenantId: snap.tenantId, employeeId: emp._id, status: "pending" })
      .sort({ startDate: 1 })
      .lean<any>();
    if (!pending) {
      throw new CommandError("NO_PENDING_LEAVE", 404, `No pending leave request found for ${emp.firstName} ${emp.lastName}.`);
    }
    const reason = String(resolved.slots.memo?.value ?? `${decision}d via command`);
    return {
      draft: { employeeId: String(emp._id), leaveRequestId: String(pending._id), decision, days: pending.totalDays, leaveType: pending.leaveType },
      checks: [{ code: "HR_SOD_REQUIRED", severity: "warn", message: `Manager sign-off required to ${decision} ${pending.totalDays}d ${pending.leaveType} leave for ${emp.firstName} ${emp.lastName}.` }],
      subject: { type: "hr.leave", id: String(pending._id), label: `${decision === "approve" ? "Approve" : "Reject"} ${pending.totalDays}d ${pending.leaveType} leave for ${emp.firstName} ${emp.lastName}` },
      undoPlan: { undoClass: "U3", action: "reverse_leave_decision", docType: "hr.leave" },
      async executePost({ tenantId, actor, session }) {
        await applyLeaveDecision({ tenantId, leaveRequestId: String(pending._id), decision, actorId: actor.id, reason, session });
        return { docType: "hr.leave", docId: String(pending._id) };
      },
    };
  },
};

export const crmCaseCreate: CommandDefinition = {
  ...CROSS_MODULE_META["crm.case.create"],
  async build(resolved: ResolvedCommand): Promise<DraftResult> {
    const partyId = resolved.slots.party?.targetId;
    const partyLabel = String(resolved.slots.party?.label ?? "");
    const title = String(resolved.slots.subject?.value ?? resolved.slots.subject?.rawText ?? "").trim();
    if (!partyId || !title) throw new CommandError("UNRESOLVED_SLOTS", 422, "Customer and case subject are required.");
    const sevRaw = String(resolved.slots.severity?.value ?? "Medium").toLowerCase();
    const severity = sevRaw.includes("crit") ? "Critical" : sevRaw.includes("high") ? "High" : sevRaw.includes("low") ? "Low" : "Medium";

    return {
      draft: { partyId, partyLabel, title, severity },
      checks: [{ code: "CRM_CASE_CREATE", severity: "info", message: `Opens a ${severity} SLA-tracked CRM case for ${partyLabel}.` }],
      subject: { type: "crm.case", id: partyId, label: `CRM Case (${severity}) — ${partyLabel}: ${title}` },
      undoPlan: { undoClass: "U2", action: "close_kernel_case", docType: "crm.case" },
      async executePost({ tenantId, actor, session }) {
        const actorObjId = mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : new mongoose.Types.ObjectId();
        let acc = await CrmAccount.findOne({ tenantId, $or: [{ partyId }, { company_name: partyLabel }] }).session(session).lean<{ _id: unknown } | null>();
        if (!acc) {
          const [createdAcc] = await CrmAccount.create(
            [{ tenantId, partyId, company_name: partyLabel, type: "Customer", status: "Active", owner_id: actorObjId, createdBy: actorObjId }],
            session ? { session } : undefined,
          );
          acc = { _id: createdAcc._id };
        }
        const seq = await getNextSequenceAtLeast(tenantId, "crm_case", 1, session ?? undefined);
        const res = await createDocument({
          tenantId,
          docType: "crm.case",
          actor: toKernelActor(actor),
          session,
          data: {
            partyId,
            account_id: acc._id,
            owner_id: actorObjId,
            createdBy: actorObjId,
            case_number: `CS-${String(seq).padStart(5, "0")}`,
            title,
            severity,
            channel: "web",
          },
        });
        return { docType: "crm.case", docId: String((res.doc as any)._id) };
      },
    };
  },
};

export const logShipmentCreate: CommandDefinition = {
  ...CROSS_MODULE_META["log.shipment.create"],
  async build(resolved: ResolvedCommand): Promise<DraftResult> {
    const origin = String(resolved.slots.origin?.value ?? "").trim();
    const destination = String(resolved.slots.destination?.value ?? "").trim();
    if (!origin || !destination) throw new CommandError("UNRESOLVED_SLOTS", 422, "Origin and destination are required.");
    const modeRaw = String(resolved.slots.mode?.value ?? "road").toLowerCase();
    const mode = (["air", "sea", "road", "rail", "courier"].includes(modeRaw) ? modeRaw : "road") as "air" | "sea" | "road" | "rail" | "courier";
    const goodsValueMinor = Number(resolved.slots.amount?.value ?? 0);

    return {
      draft: { origin, destination, mode, goodsValueMinor },
      checks: [{ code: "LOG_SHIPMENT_DRAFT", severity: "info", message: `Books a draft ${mode} shipment ${origin} → ${destination}.` }],
      subject: { type: "logistics.shipment", id: `${origin}-${destination}`, label: `Shipment (${mode}) ${origin} → ${destination}` },
      ...(goodsValueMinor > 0 ? { amountMinor: goodsValueMinor } : {}),
      undoPlan: { undoClass: "U2", action: "cancel_shipment", docType: "logistics.shipment" },
      async executePost({ tenantId, actor, session }) {
        const sh = await createLogisticsShipment({ tenantId, origin, destination, mode, goodsValueMinor, actor: { kind: "user", id: actor.id, name: actor.name }, session });
        return { docType: "logistics.shipment", docId: String(sh._id), summary: { shipmentNumber: sh.shipmentNumber } };
      },
    };
  },
};

export const projTimesheetLog: CommandDefinition = {
  ...CROSS_MODULE_META["proj.timesheet.log"],
  async build(resolved: ResolvedCommand, snap: MasterSnapshot): Promise<DraftResult> {
    const hours = parseQty(resolved.slots.hours?.value, 0);
    const empRaw = String(resolved.slots.employee?.value ?? "").trim();
    const projRaw = String(resolved.slots.project?.value ?? "").trim();
    if (hours <= 0 || hours > 24 || !empRaw || !projRaw) {
      throw new CommandError("UNRESOLVED_SLOTS", 422, "Valid hours (<=24), employee, and project are required.");
    }
    const emp = await resolveEmployeeByName(snap.tenantId, empRaw);
    const proj = await Project.findOne({ tenantId: snap.tenantId, $or: [{ projectCode: new RegExp(`^${escapeRx(projRaw)}$`, "i") }, { name: new RegExp(escapeRx(projRaw), "i") }] }).lean<any>();
    if (!proj) throw new CommandError("ENTITY_NOT_FOUND", 404, `No project matching "${projRaw}".`);

    const isoDate = String(resolved.slots.date?.value ?? snap.now.toISOString().slice(0, 10));
    const rateMinor = await resolveEmployeeHourlyRateMinor(snap.tenantId, String(emp._id));
    const costMinor = Math.round(hours * rateMinor);

    return {
      draft: { employeeId: String(emp._id), projectId: String(proj._id), hours, isoDate, rateMinor, costMinor },
      checks: [{ code: "PRJ_TIMESHEET_DRAFT", severity: "info", message: `Logs ${hours}h for ${emp.firstName} ${emp.lastName} on ${proj.name} at ₹${(rateMinor / 100).toFixed(2)}/hr.` }],
      subject: { type: "projects.timesheet", id: String(proj._id), label: `Timesheet ${hours}h — ${emp.firstName} ${emp.lastName} (${proj.name})` },
      amountMinor: costMinor,
      undoPlan: { undoClass: "U2", action: "cancel_kernel_doc", docType: "projects.timesheet" },
      async executePost({ tenantId, actor, session }) {
        const seq = await getNextSequenceAtLeast(tenantId, "prj_timesheet", 1, session ?? undefined);
        const res = await createDocument({
          tenantId,
          docType: "projects.timesheet",
          actor: toKernelActor(actor),
          session,
          data: {
            timesheetNumber: `TS-${String(seq).padStart(5, "0")}`,
            employeeId: emp._id,
            projectId: proj._id,
            weekStart: isoDate,
            entries: [{ workDate: new Date(`${isoDate}T00:00:00.000Z`), hours, billable: true, costRateMinor: rateMinor, costMinor }],
            totalHours: hours,
            billableHours: hours,
            costRateMinor: rateMinor,
            totalCostMinor: costMinor,
          },
        });
        return { docType: "projects.timesheet", docId: String((res.doc as any)._id) };
      },
    };
  },
};

/** Safe U2 document cancellation used by `undoCommandRun`. */
export async function executeU2CancelUndo(input: {
  tenantId: string;
  docType: string;
  docId: string;
  reason: string;
  actor: { id: string; name?: string; role: string; permissions?: string[] };
}): Promise<void> {
  if (!mongoose.isValidObjectId(input.docId)) {
    throw new CommandError("UNDO_CONFLICT", 409, "Invalid document id for cancellation.");
  }
  const actor = toKernelActor(input.actor);
  if (input.docType === "sales.quote") {
    const r = await SalesQuotation.updateOne(
      { _id: input.docId, tenantId: input.tenantId, status: { $in: ["draft", "sent"] } },
      { $set: { status: "cancelled" } },
    );
    if (r.modifiedCount !== 1) throw new CommandError("UNDO_CONFLICT", 409, "Quotation is already converted or cannot be cancelled.");
  } else {
    const { KernelError, transition } = await import("@/lib/kernel");
    try {
      if (input.docType === "projects.timesheet") {
        try {
          await transition({
            tenantId: input.tenantId,
            docType: "projects.timesheet",
            docId: input.docId,
            action: "submit",
            idempotencyKey: `u2-submit:${input.docId}:${Date.now()}`,
            actor,
          });
        } catch {
          // already submitted
        }
      }
      if (input.docType === "crm.case") {
        try {
          await transition({
            tenantId: input.tenantId,
            docType: "crm.case",
            docId: input.docId,
            action: "resolve",
            idempotencyKey: `u2-resolve:${input.docId}:${Date.now()}`,
            actor,
            reason: input.reason,
          });
        } catch {
          // already resolved
        }
      }
      const action =
        input.docType === "crm.case"
          ? "close"
          : input.docType === "projects.timesheet"
            ? "reject"
            : "cancel";
      const res = await transition({
        tenantId: input.tenantId,
        docType: input.docType,
        docId: input.docId,
        action,
        idempotencyKey: `u2-undo:${input.docType}:${input.docId}:${Date.now()}`,
        actor,
        reason: input.reason,
      });
      if (!res) throw new CommandError("UNDO_CONFLICT", 409, "Unable to cancel document.");
    } catch (err) {
      if (err instanceof CommandError) throw err;
      if (err instanceof KernelError) throw new CommandError(err.code, err.status, err.message);
      throw err;
    }
  }

  await appendAudit({
    tenantId: input.tenantId,
    objectType: input.docType,
    objectId: new mongoose.Types.ObjectId(input.docId),
    docNumber: input.docType,
    action: "command.undo",
    fromState: "draft",
    toState: "cancelled",
    actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
    reasonCode: input.reason,
  });
}

export const CROSS_MODULE_COMMANDS: CommandDefinition[] = [
  salesQuoteCreate,
  procRequisitionCreate,
  invStockTransfer,
  mfgOrderCreate,
  hrLeaveDecide,
  crmCaseCreate,
  logShipmentCreate,
  projTimesheetLog,
];

export function registerCrossModuleCommands(): void {
  for (const def of CROSS_MODULE_COMMANDS) registerCommand(def);
}
