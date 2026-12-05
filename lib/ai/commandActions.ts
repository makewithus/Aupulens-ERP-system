import crypto from "crypto";
import { validateQuoteInput } from "@/lib/sales/quoteValidation";
/**
 * Generalized AI Command Center action registry.
 *
 * Mirrors lib/accounting/aiActions.ts (the Finance confirm gate) but for
 * cross-module actions. Every mutation the Command Center can perform is
 * declared here with THREE things:
 *   - `destructive`: whether it deletes / irreversibly changes data (drives the
 *     louder confirm UI),
 *   - `buildPreview()`: read-only — validates the target exists and returns a
 *     human-readable description of what WOULD happen. NEVER mutates.
 *   - `execute()`: performs the mutation AND writes an audit-log record.
 *
 * The two-phase split is the whole point: `POST /api/ai/command/actions` only
 * ever calls buildPreview (so a proposal is inert), and the mutation happens
 * exclusively inside the separate confirm route after an explicit human click.
 */
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import CrmLead from "@/models/crm/Lead";
import CrmTask from "@/models/crm/Task";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import Customer from "@/models/sales/Customer";
import Employee from "@/models/hr/Employee";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import User from "@/models/auth/User";
import { getUserRoleOption, getUserRoleLabel, VALID_USER_ROLES, isRoleEnabledForModules } from "@/lib/admin/roleModules";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { generateInvoiceNumber } from "@/lib/sales/invoiceNumbering";
import { SALES_INVOICE_STATUS, DOCUMENT_STATUS, QUOTE_STATUS, SALES_ORDER_STATUS, VOUCHER_STATUS, VOUCHER_TYPE, PRODUCTION_STATUS, PRODUCTION_STATUS_LABELS, TASK_STATUS_VALUES, isValidProductionTransition, type ProductionStatus } from "@/lib/constants/statuses";
import { createSalesQuote } from "@/lib/sales/createQuote";
import { createJournalEntry } from "@/lib/accounting/posting";
import CrmAccount from "@/models/crm/Account";
import CrmOpportunity from "@/models/crm/Opportunity";
import { updateLeadViaRoute, removeLeadViaRoute, createOpportunityViaRoute, createAccountViaRoute, createContactViaRoute, createSalesOrderViaRoute, createPurchaseOrderViaRoute, createGoodsReceiptViaRoute, createStockAdjustmentViaRoute, createLeaveRequestViaRoute, createProjectViaRoute, updateProjectViaRoute, createProductionOrderViaRoute, updateProductionOrderViaRoute, createAdminTaskViaRoute, updateAdminTaskViaRoute } from "@/lib/ai/brain/routeAdapter";
import CrmContact from "@/models/crm/Contact";
import Product from "@/models/inventory/Product";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import StockTransfer from "@/models/inventory/StockTransfer";
import Warehouse from "@/models/inventory/Warehouse";
import Project from "@/models/shared/Project";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import AdminTask from "@/models/admin/Task";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import { createOrderFromQuote, DealError } from "@/lib/sales/pipelineDeals";
import { getOnHandQuantity, checkNegativeStockGuard } from "@/lib/inventory/stockGuard";

/** No discounts, charges or round-off: the same totals inputs for a quote's preview and for createSalesQuote. */
const QUOTE_TOTALS_OPTIONS = { itemLevelDiscountPercent: 0, additionalCharges: [], extraDiscount: 0, extraDiscountMode: "amount" as const, roundOff: false };
import { isValidEmail, isValidPhone } from "@/lib/sales/customerValidation";
import { businessDate, isValidDateOnly } from "@/lib/accounting/reportDate";
import { validateCustomerGstin, validateCustomerPan } from "@/lib/ai/customerDraft";
import { resolveCustomer as resolveCustomerByName, customerName as displayCustomerName, ErpToolError } from "@/lib/ai/erpQuery";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";

export class CommandActionError extends Error {}

/** The only customer fields an AI action may change, mapped to their stored paths. Anything else is rejected. */
export const CUSTOMER_UPDATE_FIELDS = {
  email: { path: "contact_details.email", label: "email" },
  phone: { path: "contact_details.phone", label: "phone" },
  mobile: { path: "contact_details.mobile", label: "mobile" },
  gstin: { path: "gstin", label: "GSTIN" },
  pan: { path: "pan", label: "PAN" },
} as const;
type CustomerUpdateField = keyof typeof CUSTOMER_UPDATE_FIELDS;

export const LEAD_STATUSES = ["New", "Attempting Contact", "Connected", "Qualified", "Nurture", "Disqualified", "Converted"];
const LEAD_SOURCES = ["Organic Search", "Paid Ads", "Referral", "Event", "Social Media", "Direct Website", "Outbound Calling", "Partner Channel", "Repeat Customer", "Website Form", "WhatsApp", "Email Import", "CSV Import", "Chatbot", "Manual Entry", "AI Copilot", "Other"];
// Chart-of-accounts categories the AI may create, mapped to the model's
// account_type + internal_group so a created ledger is immediately usable.
const LEDGER_TYPES: Record<string, { account_type: string; internal_group: string }> = {
  asset: { account_type: "asset_current", internal_group: "asset" },
  bank: { account_type: "asset_cash", internal_group: "asset" },
  cash: { account_type: "asset_cash", internal_group: "asset" },
  receivable: { account_type: "asset_receivable", internal_group: "asset" },
  "fixed asset": { account_type: "asset_fixed", internal_group: "asset" },
  liability: { account_type: "liability_current", internal_group: "liability" },
  payable: { account_type: "liability_payable", internal_group: "liability" },
  equity: { account_type: "equity", internal_group: "equity" },
  income: { account_type: "income", internal_group: "income" },
  revenue: { account_type: "income", internal_group: "income" },
  expense: { account_type: "expense", internal_group: "expense" },
};
function resolveLedgerType(raw: any): { account_type: string; internal_group: string } {
  const key = String(raw ?? "").toLowerCase().trim();
  return LEDGER_TYPES[key] || LEDGER_TYPES.expense;
}

/** The classifier phrases the task text a few different ways — accept them all. */
function taskTitleFrom(params: any): string {
  const t = params?.title || params?.taskDescription || params?.description || params?.task || params?.subject;
  return typeof t === "string" ? t.trim() : "";
}

/** Accept a numeric dueInDays; map common relative phrases; default to 3. */
function dueInDaysFrom(params: any): number {
  if (Number(params?.dueInDays) > 0) return Number(params.dueInDays);
  const phrase = String(params?.dueDate ?? params?.due ?? "").toLowerCase();
  if (/today/.test(phrase)) return 1;
  if (/tomorrow/.test(phrase)) return 1;
  if (/week/.test(phrase)) return 7;
  return 3;
}

export interface CommandActionDef {
  module: string;
  destructive: boolean;
  buildPreview: (params: any, tenantId: string) => Promise<{ summary: string; preview: Record<string, unknown> }>;
  /** ctx comes only from the executor (never from model or request input): idempotencyKey = locked proposal id + step. */
  execute: (params: any, tenantId: string, userId: string, ctx?: { idempotencyKey?: string }) => Promise<{ resultRef: string; result: unknown }>;
  /** Set only when the main chat can carry this action end to end (propose → confirm → execute), with a request it understands. */
  chat?: { does: string; example: string };
  /** Reachable only through the AI Brain (lib/ai/brain): never offered to or accepted by the Command Center. */
  brainOnly?: boolean;
}

const inFlightProductionOrders = new Map<string, Promise<{ resultRef: string; result: any }>>();

export const COMMAND_ACTIONS: Record<string, CommandActionDef> = {
  // ── CRM: create a follow-up task (non-destructive) ──────────────────────────
  create_task: {
    module: "crm",
    destructive: false,
    async buildPreview(params, _tenantId) {
      const title = taskTitleFrom(params);
      if (!title) throw new CommandActionError("A task title is required.");
      const dueInDays = dueInDaysFrom(params);
      return {
        summary: `Create a CRM task "${title}" due in ${dueInDays} day(s), assigned to you.`,
        preview: { title, category: params.category ?? "Follow Up", priority: params.priority ?? "Medium", dueInDays },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const title = taskTitleFrom(params);
      const dueInDays = dueInDaysFrom(params);
      const doc = await CrmTask.create({
        tenantId,
        title,
        category: params.category,
        priority: params.priority ?? "Medium",
        due_date: new Date(Date.now() + dueInDays * 86_400_000),
        assigned_to_id: userId,
        createdBy: userId,
        linked_lead_id: params.leadId || undefined,
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Task", record_id: doc._id, new_value: title });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── CRM: change a lead's status (mutation, non-destructive) ──────────────────
  update_lead_status: {
    module: "crm",
    destructive: false,
    async buildPreview(params, tenantId) {
      await connectDB();
      if (!LEAD_STATUSES.includes(params?.status)) throw new CommandActionError(`Invalid lead status. Must be one of: ${LEAD_STATUSES.join(", ")}.`);
      const lead = await CrmLead.findOne({ _id: params.leadId, tenantId }).select("lead_name status").lean<{ lead_name: string; status: string }>();
      if (!lead) throw new CommandActionError("Lead not found.");
      return {
        summary: `Change lead "${lead.lead_name}" status from "${lead.status}" to "${params.status}".`,
        preview: { leadName: lead.lead_name, from: lead.status, to: params.status },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const lead = await CrmLead.findOne({ _id: params.leadId, tenantId });
      if (!lead) throw new CommandActionError("Lead not found.");
      const from = lead.status;
      lead.status = params.status;
      await lead.save();
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "status_changed", record_type: "Lead", record_id: lead._id, old_value: from, new_value: params.status });
      return { resultRef: String(lead._id), result: { from, to: params.status } };
    },
  },

  // ── CRM: change a lead's details through PUT /api/crm/leads/[id] (Brain only) ─
  update_lead: {
    module: "crm",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await leadUpdatePlan(params, tenantId);
      return { summary: plan.summary, preview: { leadName: plan.leadName, changes: plan.diffs, snapshot: plan.snapshot } };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await leadUpdatePlan(params, tenantId);
      assertUnchanged(params.expected, plan.doc, `Lead "${plan.leadName}"`);
      const updated = await updateLeadViaRoute(plan.leadId, plan.body, { tenantId });
      try {
        // Field names only: the values are personal data and the lead itself holds them.
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "updated", record_type: "Lead", record_id: plan.leadId, new_value: `${plan.leadName}: ${Object.keys(plan.body).join(", ")}` });
      } catch (auditErr) {
        console.error("[ai-brain] Lead updated but audit log write failed", { leadId: plan.leadId, errorType: (auditErr as Error)?.name });
      }
      return { resultRef: plan.leadId, result: updated };
    },
  },

  // ── CRM: delete a lead the way the CRM screen does (Brain only). Recoverable, unlike delete_lead ─
  remove_lead: {
    module: "crm",
    destructive: true,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const lead = await removableLead(params, tenantId);
      return {
        summary: `Delete lead "${lead.lead_name}"${lead.company_name ? ` (${lead.company_name})` : ""}. As on the CRM screen, it is marked Disqualified with the reason Deleted, and the record stays in CRM.`,
        preview: { leadName: lead.lead_name, snapshot: fieldSnapshot(lead, ["status"]) },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const lead = await removableLead(params, tenantId);
      assertUnchanged(params.expected, lead, `Lead "${lead.lead_name}"`);
      const updated = await removeLeadViaRoute(String(lead._id), { tenantId });
      try {
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "deleted", record_type: "Lead", record_id: lead._id, old_value: lead.lead_name });
      } catch (auditErr) {
        console.error("[ai-brain] Lead deleted but audit log write failed", { leadId: String(lead._id), errorType: (auditErr as Error)?.name });
      }
      return { resultRef: String(lead._id), result: updated };
    },
  },

  // ── CRM: DELETE a lead (DESTRUCTIVE — the confirm-gate demo) ─────────────────
  delete_lead: {
    module: "crm",
    destructive: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const lead = await CrmLead.findOne({ _id: params.leadId, tenantId }).select("lead_name company_name status").lean<{ lead_name: string; company_name?: string; status: string }>();
      if (!lead) throw new CommandActionError("Lead not found.");
      return {
        summary: `PERMANENTLY DELETE lead "${lead.lead_name}"${lead.company_name ? ` (${lead.company_name})` : ""}. This cannot be undone.`,
        preview: { leadName: lead.lead_name, company: lead.company_name, status: lead.status, irreversible: true },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const lead = await CrmLead.findOne({ _id: params.leadId, tenantId }).select("lead_name");
      if (!lead) throw new CommandActionError("Lead not found.");
      const name = lead.lead_name;
      // Audit BEFORE delete so the record_id is captured even though the row goes.
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "deleted", record_type: "Lead", record_id: lead._id, old_value: name });
      await CrmLead.deleteOne({ _id: params.leadId, tenantId });
      return { resultRef: String(params.leadId), result: { deleted: true, leadName: name } };
    },
  },

  // ── CRM: create a lead (non-destructive) ────────────────────────────────────
  create_lead: {
    module: "crm",
    destructive: false,
    async buildPreview(params) {
      const name = String(params?.lead_name || params?.leadName || params?.name || "").trim();
      if (!name) throw new CommandActionError("A lead name is required (the person or company to add).");
      return {
        summary: `Create a new CRM lead "${name}"${params?.company_name || params?.company ? ` at ${params.company_name || params.company}` : ""}, assigned to you.`,
        preview: { lead_name: name, company_name: params?.company_name || params?.company, email: params?.email, phone: params?.phone, source: LEAD_SOURCES.includes(params?.source) ? params.source : "AI Copilot" },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const name = String(params?.lead_name || params?.leadName || params?.name || "").trim();
      if (!name) throw new CommandActionError("A lead name is required.");
      const doc = await CrmLead.create({
        tenantId,
        lead_name: name,
        company_name: params?.company_name || params?.company || undefined,
        email: params?.email || undefined,
        phone: params?.phone || undefined,
        source: LEAD_SOURCES.includes(params?.source) ? params.source : "AI Copilot",
        status: "New",
        owner_id: userId,
        createdBy: userId,
        notes: params?.notes || undefined,
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Lead", record_id: doc._id, new_value: name });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── Sales/CRM: create a customer (non-destructive) ──────────────────────────
  create_customer: {
    module: "sales",
    destructive: false,
    chat: { does: "create a new customer (asks for anything missing, then saves after the user confirms)", example: "Create a customer named Acme Traders, company, email accounts@acme.in" },
    async buildPreview(params) {
      const name = String(params?.name || params?.customerName || params?.companyName || "").trim();
      if (!name) throw new CommandActionError("A customer name is required.");
      const isCompany = params?.is_company ?? Boolean(params?.companyName && !params?.firstName);
      return {
        summary: `Create a new ${isCompany ? "company" : "individual"} customer "${name}"${params?.email ? ` (${params.email})` : ""}.`,
        preview: { name, is_company: !!isCompany, email: params?.email, phone: params?.phone, gstin: params?.gstin, currency: params?.currency || "INR" },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const name = String(params?.name || params?.customerName || params?.companyName || "").trim();
      if (!name) throw new CommandActionError("A customer name is required.");
      const isCompany = params?.is_company ?? Boolean(params?.companyName && !params?.firstName);
      const doc = await Customer.create({
        tenantId,
        createdBy: userId,
        header: {
          name,
          is_company: !!isCompany,
          displayName: name,
          companyName: params?.companyName || (isCompany ? name : undefined),
          firstName: params?.firstName || undefined,
          lastName: params?.lastName || undefined,
        },
        contact_details: {
          email: params?.email || undefined,
          phone: params?.phone || undefined,
          mobile: params?.mobile || undefined,
        },
        gstin: params?.gstin || undefined,
        pan: params?.pan || undefined,
        currency: params?.currency || "INR",
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Customer", record_id: doc._id, new_value: name });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── HR: create an employee (non-destructive) ────────────────────────────────
  create_employee: {
    module: "hr",
    destructive: false,
    async buildPreview(params) {
      const firstName = String(params?.firstName || params?.first_name || "").trim();
      const lastName = String(params?.lastName || params?.last_name || "").trim();
      const email = String(params?.email || "").trim();
      const phone = String(params?.phone || params?.mobile || "").trim();
      if (!firstName || !lastName) throw new CommandActionError("Both first name and last name are required for an employee.");
      if (!email) throw new CommandActionError("An email is required for an employee.");
      if (!phone) throw new CommandActionError("A phone number is required for an employee.");
      return {
        summary: `Create a new employee "${firstName} ${lastName}" (${email})${params?.designation ? `, ${params.designation}` : ""}.`,
        preview: { firstName, lastName, email, phone, designation: params?.designation, employmentType: params?.employmentType || "full-time" },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const firstName = String(params?.firstName || params?.first_name || "").trim();
      const lastName = String(params?.lastName || params?.last_name || "").trim();
      const email = String(params?.email || "").trim();
      const phone = String(params?.phone || params?.mobile || "").trim();
      if (!firstName || !lastName || !email || !phone) throw new CommandActionError("First name, last name, email and phone are all required.");
      // Auto-generate a unique-ish employee code (EMP-<count+1>) if not supplied.
      const count = await Employee.countDocuments({ tenantId });
      const employeeCode = String(params?.employeeCode || `EMP-${String(count + 1).padStart(4, "0")}`);
      const doc = await Employee.create({
        tenantId,
        employeeCode,
        firstName,
        lastName,
        email,
        phone,
        designation: params?.designation || undefined,
        employmentType: params?.employmentType || "full-time",
        dateOfJoining: params?.dateOfJoining ? new Date(params.dateOfJoining) : new Date(),
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Employee", record_id: doc._id, new_value: `${firstName} ${lastName}` });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── Finance: create a ledger / chart-of-accounts account (non-destructive) ──
  create_ledger: {
    module: "finance",
    destructive: false,
    async buildPreview(params) {
      const name = String(params?.name || params?.ledgerName || params?.accountName || "").trim();
      if (!name) throw new CommandActionError("A ledger name is required.");
      const { account_type, internal_group } = resolveLedgerType(params?.type || params?.category || params?.internal_group);
      return {
        summary: `Create a new ${internal_group} ledger "${name}" (type: ${account_type}).`,
        preview: { name, account_type, internal_group, code: params?.code },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const name = String(params?.name || params?.ledgerName || params?.accountName || "").trim();
      if (!name) throw new CommandActionError("A ledger name is required.");
      const { account_type, internal_group } = resolveLedgerType(params?.type || params?.category || params?.internal_group);
      const count = await Account.countDocuments({ tenantId });
      const code = String(params?.code || `${1000 + count + 1}`);
      const doc = await Account.create({
        tenantId,
        name,
        accountName: name,
        code,
        accountCode: code,
        account_type,
        internal_group,
        currency: params?.currency || "INR",
        isActive: true,
        status: "active",
        createdBy: userId,
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Account", record_id: doc._id, new_value: name });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── Finance: DELETE a ledger (DESTRUCTIVE — guarded) ────────────────────────
  delete_ledger: {
    module: "finance",
    destructive: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const acc = await resolveAccount(params, tenantId);
      if ((acc as any).isSystemSeeded) throw new CommandActionError(`"${(acc as any).name || (acc as any).accountName}" is a system ledger and cannot be deleted.`);
      if ((acc as any).isLocked) throw new CommandActionError(`"${(acc as any).name || (acc as any).accountName}" is locked and cannot be deleted.`);
      const inUse = await JournalEntry.exists({ tenantId, "lineIds.accountId": (acc as any)._id });
      if (inUse) throw new CommandActionError(`This ledger has posted transactions and cannot be deleted. Deactivate it instead.`);
      const label = (acc as any).name || (acc as any).accountName;
      return {
        summary: `PERMANENTLY DELETE the ledger "${label}". This cannot be undone.`,
        preview: { name: label, code: (acc as any).code || (acc as any).accountCode, irreversible: true },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const acc = await resolveAccount(params, tenantId);
      if ((acc as any).isSystemSeeded || (acc as any).isLocked) throw new CommandActionError("This ledger cannot be deleted.");
      const inUse = await JournalEntry.exists({ tenantId, "lineIds.accountId": (acc as any)._id });
      if (inUse) throw new CommandActionError("This ledger has posted transactions and cannot be deleted.");
      const label = (acc as any).name || (acc as any).accountName;
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "deleted", record_type: "Account", record_id: (acc as any)._id, old_value: label });
      await Account.deleteOne({ _id: (acc as any)._id, tenantId });
      return { resultRef: String((acc as any)._id), result: { deleted: true, name: label } };
    },
  },

  // ── Sales/Finance: generate a customer invoice (created as DRAFT) ───────────
  // Reuses the SAME totals + numbering engine as the manual invoice form, so GST
  // and amounts are identical to a hand-entered invoice. Draft = nothing posts
  // to the ledger until the user reviews and saves it in the invoice screen.
  create_invoice: {
    module: "sales",
    destructive: false,
    async buildPreview(params, tenantId) {
      await connectDB();
      const customer = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required (e.g. an item name, quantity and price).");
      const totals = computeInvoiceTotals({
        lineItems, itemLevelDiscountPercent: 0, additionalCharges: [],
        extraDiscount: 0, extraDiscountMode: "amount", roundOff: false,
        tdsRate: 0, tcsRate: 0,
      });
      return {
        summary: `Create a DRAFT invoice for "${(customer as any).__name}" with ${lineItems.length} line item(s), total ₹${totals.totalAmount.toLocaleString("en-IN")}. It will be saved as a draft for you to review.`,
        preview: {
          customer: (customer as any).__name,
          lineItems: lineItems.map((l) => ({ name: l.name, qty: l.qty, unitPrice: l.unitPrice, taxRate: l.taxRate })),
          taxableAmount: totals.taxableAmount,
          totalAmount: totals.totalAmount,
          status: "draft",
        },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const customer = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required.");
      const totals = computeInvoiceTotals({
        lineItems, itemLevelDiscountPercent: 0, additionalCharges: [],
        extraDiscount: 0, extraDiscountMode: "amount", roundOff: false,
        tdsRate: 0, tcsRate: 0,
      });
      const { number } = await generateInvoiceNumber(tenantId);
      const lineItemsWithTotals = lineItems.map((li, i) => ({ ...li, lineTotal: totals.computedLines[i]?.lineTotal ?? 0 }));
      const doc = new SalesInvoice({
        tenantId,
        number,
        customerId: (customer as any)._id,
        invoiceDate: new Date(),
        dueDate: params?.dueDate ? new Date(params.dueDate) : new Date(),
        reference: params?.reference || undefined,
        lineItems: lineItemsWithTotals,
        additionalCharges: [],
        taxableAmount: totals.taxableAmount,
        totalDiscount: totals.totalDiscount,
        totalAmount: totals.totalAmount,
        taxes: { tds: 0, tcs: 0, gstBreakup: totals.gstBreakup },
        notes: params?.notes || undefined,
        status: SALES_INVOICE_STATUS.DRAFT,
        createdBy: userId,
      });
      await doc.save();
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "SalesInvoice", record_id: doc._id, new_value: `${number} (${(customer as any).__name})` });
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── Sales: create a DRAFT quote (AI Brain only) ──────────────────────────────
  // Reuses createSalesQuote (the quotes API's own service). Status is fixed to draft here, never taken from input:
  // "sent" would email the customer. The quote number is always generated by the service.
  create_quote: {
    module: "sales",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const customer = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required (e.g. an item name, quantity and price).");
      const totals = computeInvoiceTotals({ ...QUOTE_TOTALS_OPTIONS, lineItems, tdsRate: 0, tcsRate: 0 });
      return {
        summary: `Create a DRAFT quote for "${(customer as any).__name}": ${lineItems.map((l) => `${l.qty} × ${l.name} at ₹${l.unitPrice.toLocaleString("en-IN")}${l.taxRate ? ` + ${l.taxRate}% GST` : ""}`).join("; ")}. Total ₹${totals.totalAmount.toLocaleString("en-IN")}. Saved as a draft; nothing is sent to the customer.`,
        preview: { customer: (customer as any).__name, lineItems: lineItems.map((l) => ({ name: l.name, qty: l.qty, unitPrice: l.unitPrice, taxRate: l.taxRate })), totalAmount: totals.totalAmount, status: "draft" },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const customer = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required.");
      const quote = await createSalesQuote(tenantId, userId, {
        ...QUOTE_TOTALS_OPTIONS, customerId: (customer as any)._id, lineItems, status: QUOTE_STATUS.DRAFT,
        reference: params?.reference || undefined, subject: params?.subject || undefined,
      });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "SalesQuotation", record_id: quote._id, new_value: `${quote.quoteNumber} (${(customer as any).__name})` });
      return { resultRef: String(quote._id), result: quote };
    },
  },

  // ── CRM: create an opportunity (AI Brain only) ───────────────────────────────
  // Runs the existing POST /api/crm/opportunities in-process as the user (its requireRole, defaults, audit and
  // activity log), with a body built here from an allowlist and an account checked in this workspace.
  create_opportunity: {
    module: "crm",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const { account, body } = await opportunityBody(params, tenantId);
      const parts = [
        body.amount !== undefined ? `₹${Number(body.amount).toLocaleString("en-IN")}` : "amount not given (₹0)",
        `stage ${body.stage ?? "Prospecting (default)"}`,
        body.expected_close_date ? `expected close ${body.expected_close_date}` : undefined,
        body.probability !== undefined ? `${body.probability}% probability` : undefined,
      ].filter(Boolean);
      return { summary: `Create a CRM opportunity "${body.deal_name}" for account "${account}": ${parts.join(", ")}. Owner: you.`, preview: { account, ...body, account_id: undefined } };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const { body } = await opportunityBody(params, tenantId);
      const opp = await createOpportunityViaRoute(body, { tenantId, userId });
      return { resultRef: String(opp._id), result: opp };
    },
  },

  // ── CRM: create an account (AI Brain only) ───────────────────────────────────
  // Runs the existing POST /api/crm/accounts in-process as the user (its requireRole, same-name check, defaults),
  // with a body built here from an allowlist. The route writes no audit, so this action does.
  create_account: {
    module: "crm",
    destructive: false,
    brainOnly: true,
    async buildPreview(params) {
      const body = accountBody(params);
      const details = [body.type, body.industry, body.size && `${body.size} employees`, body.segment, body.tax_id && `tax id ${body.tax_id}`, body.website].filter(Boolean).join(", ");
      return { summary: `Create a CRM account "${body.company_name}"${details ? ` (${details})` : ""}. Owner: you.`, preview: body };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const body = accountBody(params);
      const account = await createAccountViaRoute(body, { tenantId, userId });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Account", record_id: account._id, new_value: body.company_name });
      return { resultRef: String(account._id), result: account };
    },
  },

  // ── CRM: create a contact (AI Brain only) ────────────────────────────────────
  // Runs the existing POST /api/crm/contacts in-process as the user; the route writes no audit, so this action does.
  create_contact: {
    module: "crm",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const { account, body } = await contactBody(params, tenantId);
      const details = [body.designation, body.email, body.mobile, body.role_in_buying].filter(Boolean).join(", ");
      return { summary: `Create a CRM contact "${body.first_name} ${body.last_name}" at "${account}"${details ? ` (${details})` : ""}.`, preview: { account, ...body, account_id: undefined } };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const { body } = await contactBody(params, tenantId);
      const contact = await createContactViaRoute(body, { tenantId, userId });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "Contact", record_id: contact._id, new_value: `${body.first_name} ${body.last_name}` });
      return { resultRef: String(contact._id), result: contact };
    },
  },

  // ── Sales: create a DRAFT sales order (AI Brain only) ────────────────────────
  // Runs the existing POST /api/sales/sales-orders in-process (its numbering and totals) with status fixed to draft,
  // a customer checked in this workspace and normalised lines. The route writes no audit, so this action does.
  create_sales_order: {
    module: "sales",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const customer: any = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required (e.g. an item name, quantity and price).");
      const totals = salesOrderTotals(lineItems);
      return {
        summary: `Create a DRAFT sales order for "${customer.__name}": ${lineItems.map((l) => `${l.qty} × ${l.name} at ₹${l.unitPrice.toLocaleString("en-IN")}${l.taxRate ? ` + ${l.taxRate}% GST` : ""}`).join("; ")}. Total ₹${totals.totalAmount.toLocaleString("en-IN")}. Saved as a draft; nothing is confirmed or shipped.`,
        preview: { customer: customer.__name, lineItems: lineItems.map((l) => ({ name: l.name, qty: l.qty, unitPrice: l.unitPrice, taxRate: l.taxRate })), totalAmount: totals.totalAmount, status: "draft" },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const customer: any = await resolveCustomer(params, tenantId);
      const lineItems = normalizeInvoiceLines(params);
      if (lineItems.length === 0) throw new CommandActionError("At least one line item is required.");
      const body: Record<string, unknown> = { customerId: String(customer._id), lineItems, status: SALES_ORDER_STATUS.DRAFT };
      if (params?.referenceNumber) body.referenceNumber = String(params.referenceNumber).slice(0, 100);
      if (params?.customerNotes) body.customerNotes = String(params.customerNotes).slice(0, 1000);
      if (params?.expectedShipmentDate) {
        const d = String(params.expectedShipmentDate);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(new Date(d).getTime())) throw new CommandActionError("The expected shipment date must be a date (YYYY-MM-DD).");
        body.expectedShipmentDate = d;
      }
      const order: any = await createSalesOrderViaRoute(body, { tenantId });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "SaleOrder", record_id: order._id, new_value: `${order.header?.name ?? ""} (${customer.__name})` });
      return { resultRef: String(order._id), result: order };
    },
  },

  // ── Sales: convert a quotation to a Sales Order (AI Brain only) ───────────────
  // Moves an existing quote into a CONFIRMED Sales Order reusing createOrderFromQuote.
  // Enforces server-validated expiry acknowledgement, 4-layer duplicate prevention,
  // prominent status disclosure, and self-healing state reconciliation.
  convert_quote_to_order: {
    module: "sales",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const quote = await resolveQuoteTarget(params, tenantId);
      const customer: any = await Customer.findOne({ _id: quote.customerId, tenantId }).lean();
      const custName = customer?.header?.displayName || customer?.header?.name || "Customer";

      if (quote.saleOrderId) {
        const existing: any = await SaleOrder.findOne({ _id: quote.saleOrderId, tenantId }).lean();
        throw new CommandActionError(`This quotation has already been converted to Sales Order ${existing?.header?.name || existing?._id || ""}.`);
      }
      const existingByQuote: any = await SaleOrder.findOne({ tenantId, quoteId: quote._id }).lean();
      if (existingByQuote) {
        const check = validateReconciliationConsistency(quote, existingByQuote);
        if (!check.valid) {
          throw new CommandActionError(
            `Cannot reconcile quotation ${quote.quoteNumber}: existing Sales Order ${existingByQuote.header?.name || existingByQuote._id} has inconsistent data (${check.reason}). Manual review required.`
          );
        }
        return {
          summary: `Reconcile Quote ${quote.quoteNumber} with existing Sales Order ${existingByQuote.header?.name || existingByQuote._id}. Upon confirmation, Quote ${quote.quoteNumber} will be updated to ACCEPTED and linked to this Sales Order.`,
          preview: {
            quoteId: String(quote._id),
            quoteNumber: quote.quoteNumber,
            customer: custName,
            customerId: String(quote.customerId),
            totalAmount: existingByQuote.totals?.amountTotal ?? quote.totalAmount,
            resultingOrderStatus: "CONFIRMED",
            quoteStatusTransition: "ACCEPTED",
            reconcilingExistingOrder: true,
          },
        };
      }
      if (quote.status === QUOTE_STATUS.REJECTED) {
        throw new CommandActionError("A rejected quote cannot be moved to a sales order. Re-open the quote first.");
      }
      if (quote.status === QUOTE_STATUS.INVOICED) {
        throw new CommandActionError("This quote has already been invoiced.");
      }

      const isExpired = !!(quote.expiryDate && new Date(quote.expiryDate) < new Date());
      const expectedSig = computeQuotationStateSignature(quote);
      if (isExpired && params?.expiryAcknowledgementSignature !== expectedSig) {
        throw new CommandActionError(
          `Quotation ${quote.quoteNumber} expired on ${new Date(quote.expiryDate).toISOString().slice(0, 10)}. Converting an expired quotation will generate a CONFIRMED Sales Order based on outdated terms. Explicit server-validated acknowledgement is required before a proposal can be generated.`
        );
      }

      const lines = quote.lineItems || [];
      const items = lines.map((l: any) => `${l.qty} × ${l.name} at ₹${Number(l.unitPrice || 0).toLocaleString("en-IN")}${l.taxRate ? ` + ${l.taxRate}% GST` : ""}`).join("; ");
      const totalStr = `₹${Number(quote.totalAmount || 0).toLocaleString("en-IN")}`;
      const expiryWarning = isExpired ? `⚠️ EXPIRED QUOTATION ACKNOWLEDGED (Expired on ${new Date(quote.expiryDate).toISOString().slice(0, 10)}): ` : "";

      return {
        summary: `${expiryWarning}Convert Quote ${quote.quoteNumber} into a CONFIRMED Sales Order for "${custName}": ${items}. Total ${totalStr}. Upon confirmation, Quote ${quote.quoteNumber} will become ACCEPTED and an active, confirmed Sales Order will be created ready for fulfillment/invoicing.`,
        preview: {
          quoteId: String(quote._id),
          quoteNumber: quote.quoteNumber,
          customer: custName,
          customerId: String(quote.customerId),
          totalAmount: quote.totalAmount,
          resultingOrderStatus: "CONFIRMED",
          quoteStatusTransition: "ACCEPTED",
          quoteExpired: isExpired,
          expiryDate: quote.expiryDate ? new Date(quote.expiryDate).toISOString().slice(0, 10) : undefined,
          acknowledgedByUser: isExpired ? true : undefined,
          lineItems: lines.map((l: any) => ({ name: l.name, qty: l.qty, unitPrice: l.unitPrice, taxRate: l.taxRate })),
        },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const quote = await resolveQuoteTarget(params, tenantId);

      // Revalidate expiry state before execution
      const isExpired = !!(quote.expiryDate && new Date(quote.expiryDate) < new Date());
      if (isExpired) {
        const expectedSig = computeQuotationStateSignature(quote);
        if (!params?.expiryAcknowledgementSignature || params.expiryAcknowledgementSignature !== expectedSig) {
          throw new CommandActionError(
            `Quotation ${quote.quoteNumber} terms or expiry state have changed since proposal creation. Explicit re-acknowledgement is required.`
          );
        }
      }

      // 1. Reconciliation: Check if an order for this quote already exists in this tenant (e.g. from previous run or race)
      const existingOrder: any = await SaleOrder.findOne({ tenantId, quoteId: quote._id });
      if (existingOrder) {
        const check = validateReconciliationConsistency(quote, existingOrder);
        if (!check.valid) {
          throw new CommandActionError(
            `Cannot reconcile quotation ${quote.quoteNumber}: existing Sales Order ${existingOrder.header?.name || existingOrder._id} has inconsistent data (${check.reason}). Preserving all existing records; manual review required.`
          );
        }

        if (!quote.saleOrderId || String(quote.saleOrderId) !== String(existingOrder._id) || quote.status !== QUOTE_STATUS.ACCEPTED) {
          await SalesQuotation.updateOne(
            { _id: quote._id, tenantId, $or: [{ saleOrderId: null }, { saleOrderId: existingOrder._id }] },
            {
              $set: {
                saleOrderId: existingOrder._id,
                status: quote.status === QUOTE_STATUS.INVOICED ? quote.status : QUOTE_STATUS.ACCEPTED,
                isConvertingToOrder: false,
              },
              $unset: { orderConversionStartedAt: 1, pipelineStage: 1 },
            }
          );
        }
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "converted", record_type: "SalesQuotation", record_id: quote._id, new_value: `Reconciled existing Sales Order ${existingOrder.header?.name ?? ""} (${quote.quoteNumber})` });
        return { resultRef: String(existingOrder._id), result: existingOrder };
      }

      // 2. Otherwise run createOrderFromQuote
      let order: any;
      try {
        order = await createOrderFromQuote({ tenantId, userId, quote });
      } catch (err: any) {
        if (err instanceof DealError) {
          const raceOrder: any = await SaleOrder.findOne({ tenantId, quoteId: quote._id });
          if (raceOrder) {
            const check = validateReconciliationConsistency(quote, raceOrder);
            if (!check.valid) {
              throw new CommandActionError(
                `Conversion encountered a concurrency race and existing Sales Order ${raceOrder.header?.name || raceOrder._id} is inconsistent (${check.reason}). Preserving all existing records; manual review required.`
              );
            }
            if (!quote.saleOrderId || String(quote.saleOrderId) !== String(raceOrder._id)) {
              await SalesQuotation.updateOne(
                { _id: quote._id, tenantId, $or: [{ saleOrderId: null }, { saleOrderId: raceOrder._id }] },
                {
                  $set: {
                    saleOrderId: raceOrder._id,
                    status: quote.status === QUOTE_STATUS.INVOICED ? quote.status : QUOTE_STATUS.ACCEPTED,
                    isConvertingToOrder: false,
                  },
                  $unset: { orderConversionStartedAt: 1, pipelineStage: 1 },
                }
              );
            }
            return { resultRef: String(raceOrder._id), result: raceOrder };
          }
          throw new CommandActionError(err.message);
        }
        throw err;
      }

      await CrmAuditLog.create({
        tenantId,
        user_id: userId,
        action: "converted",
        record_type: "SalesQuotation",
        record_id: quote._id,
        new_value: `Converted to Sales Order ${order.header?.name ?? ""} (${quote.quoteNumber})`,
      });
      return { resultRef: String(order._id), result: order };
    },
  },

  // ── Purchasing: create a DRAFT purchase order (AI Brain only) ───────────────
  // Runs the existing POST /api/finance/purchase-orders in-process (its numbering and totals) with a body built here.
  // The route writes no audit, so this action does.
  create_purchase_order: {
    module: "finance",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const po = await purchaseOrderBody(params, tenantId);
      const rs = (n: number) => `₹${n.toLocaleString("en-IN")}`;
      const items = po.lines.map((l) => `${l.qty} × ${l.name} at ${rs(l.price)}${l.fromCost ? " (product cost price)" : ""} = ${rs(l.subtotal)}`).join("; ");
      return {
        summary: `Create a DRAFT purchase order with supplier "${po.supplier}": ${items}. Subtotal ${rs(po.totals.untaxed)}, tax 18% ${rs(po.totals.tax)}, total ${rs(po.totals.total)} (the purchase-order module applies a flat 18% tax). Saved as a draft; nothing is sent to the supplier or received.`,
        preview: { supplier: po.supplier, lines: po.lines.map(({ productId: _p, ...l }) => l), totals: po.totals },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const po = await purchaseOrderBody(params, tenantId);
      const order = await createPurchaseOrderViaRoute(po.body, { tenantId, userId });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "PurchaseOrder", record_id: order._id, new_value: `${order.name ?? ""} (${po.supplier})` });
      return { resultRef: String(order._id), result: order };
    },
  },

  // ── Inventory: record goods received against a PO (AI Brain only) ────────────
  // Creates the incoming receipt and marks it "Goods received — QC pending" through the existing transfer routes, then
  // stops. QC, GRN approval and posting (stock + PO receivedQty) are done by a person on the Receipts screen.
  create_goods_receipt: {
    module: "inventory",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const r = await goodsReceiptPlan(params, tenantId);
      const items = r.items.map((i) => `${i.qty} × ${i.name} (ordered ${i.ordered}, received ${i.received}${i.awaiting ? `, awaiting QC ${i.awaiting}` : ""}; ${i.leftAfter} still to come after this)`).join("; ");
      return {
        summary: `Record goods received against purchase order ${r.po} from "${r.supplier}": ${items}. It is saved as "Goods received — QC pending". Stock and the PO's received quantities change only after a person passes QC, approves the GRN and posts it on the Receipts screen.`,
        preview: { purchaseOrder: r.po, supplier: r.supplier, items: r.items.map(({ productId: _p, ...i }) => i) },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const r = await goodsReceiptPlan(params, tenantId); // re-checked now: another receipt may have been recorded since the plan
      const receipt = await createGoodsReceiptViaRoute(r.body, { tenantId });
      await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "GoodsReceipt", record_id: receipt._id, new_value: `${receipt.header?.name ?? ""} for ${r.po} (QC pending)` });
      return { resultRef: String(receipt._id), result: receipt };
    },
  },

  // ── Inventory: stock adjustment (Brain-only, reviewed write) ────────────────
  // Adjusts on-hand stock (positive or negative) for a product in a warehouse.
  // Re-validates stock availability and guards against negative balances.
  create_stock_adjustment: {
    module: "inventory",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await stockAdjustmentPlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await stockAdjustmentPlan(params, tenantId); // Revalidate stock availability and business rules at execution time!
      const stockEntry = await createStockAdjustmentViaRoute(plan.body, { tenantId, userId });
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "created",
          record_type: "StockAdjustment",
          record_id: stockEntry._id,
          new_value: `${plan.prodName} (${plan.sign} in ${plan.whName}) — ${plan.reason}`,
        });
      } catch (auditErr) {
        console.error("[ai-brain] Stock adjustment created but audit log write failed", {
          stockId: stockEntry._id,
          errorType: (auditErr as Error)?.name
        });
      }
      return { resultRef: String(stockEntry._id), result: stockEntry };
    },
  },

  // ── Finance: draft a balanced journal entry / financial record ──────────────
  // The AI proposes a balanced set of debit/credit lines against REAL ledgers;
  // the entry is created as a DRAFT for the user to review and post from the
  // Finance module (nothing hits the general ledger until they post it).
  create_journal_entry: {
    module: "finance",
    destructive: false,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await journalEntryPlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await journalEntryPlan(params, tenantId);
      const name = `AI-JV-${Date.now()}`;
      const doc = await createJournalEntry({
        tenantId,
        header: {
          name,
          date: plan.body.header.date,
          ref: plan.body.header.ref,
          journalType: plan.body.header.journalType as any,
        },
        lineIds: plan.body.lineIds,
        totals: plan.body.totals,
        status: DOCUMENT_STATUS.DRAFT,
        voucherStatus: VOUCHER_STATUS.DRAFT,
        voucherType: VOUCHER_TYPE.JOURNAL,
        createdBy: userId,
        origin: "manual",
      }, null, { strictDraft: true }); // ACC-05 (AT-20): hard guard errors go back to the assistant
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "created",
          record_type: "JournalEntry",
          record_id: doc._id,
          new_value: journalNarration(params),
        });
      } catch (auditErr) {
        console.error("[ai-brain] Journal entry created but audit log write failed", {
          journalId: doc._id,
          errorType: (auditErr as Error)?.name
        });
      }
      return { resultRef: String(doc._id), result: doc };
    },
  },

  // ── HR: submit a leave request (Brain-only, reviewed write) ────────────────
  // Proposes a leave request for an employee with balance validation.
  // Created strictly in PENDING status for manager approval.
  // The AI Brain NEVER approves/rejects requests; leave balances are deducted
  // only when approved by an HR manager on the Leave screen.
  create_leave_request: {
    module: "hr",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await leaveRequestPlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await leaveRequestPlan(params, tenantId); // Revalidate business rules and employee leave balance at execution time!
      const leave = await createLeaveRequestViaRoute(plan.body, { tenantId, userId });
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "created",
          record_type: "LeaveRequest",
          record_id: leave._id,
          new_value: `${plan.employeeName} (${plan.employeeCode}) — ${plan.leaveType} leave for ${plan.totalDays} day(s) (${plan.dateRange}) — Reason: ${plan.reason}`,
        });
      } catch (auditErr) {
        console.error("[ai-brain] Leave request created but audit log write failed", {
          leaveId: leave._id,
          errorType: (auditErr as Error)?.name
        });
      }
      return { resultRef: String(leave._id), result: leave };
    },
  },

  // ── Projects: create a project (Brain-only, reviewed write) ─────────────────
  create_project: {
    module: "projects",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await projectCreatePlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      await assertProjectWriteAllowed(tenantId, userId);
      const plan = await projectCreatePlan(params, tenantId, userId);
      const created = await createProjectViaRoute(plan.body, { tenantId, userId });
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "created",
          record_type: "Project",
          record_id: created._id,
          new_value: `${created.name} (${created.status || "planning"}, ${created.priority || "Medium"})`,
        });
      } catch (auditErr) {
        console.error("[ai-brain] Project created but audit log write failed", {
          projectId: created._id,
          errorType: (auditErr as Error)?.name
        });
      }
      return { resultRef: String(created._id), result: created };
    },
  },

  // ── Projects: update an existing project (Brain-only, reviewed write) ───────
  update_project: {
    module: "projects",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await projectUpdatePlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await projectUpdatePlan(params, tenantId);
      assertUnchanged(params.expected, plan.doc, `Project "${plan.projectName}"`);
      await assertProjectWriteAllowed(tenantId, userId, plan);
      const updated = await updateProjectViaRoute(plan.projectId, plan.body, { tenantId, userId });
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "updated",
          record_type: "Project",
          record_id: plan.projectId,
          new_value: `${plan.projectName}: ${plan.diffs.map((d) => `${d.field} -> ${d.to}`).join(", ")}`,
        });
      } catch (auditErr) {
        console.error("[ai-brain] Project updated but audit log write failed", {
          projectId: plan.projectId,
          errorType: (auditErr as Error)?.name
        });
      }
      return { resultRef: String(plan.projectId), result: updated };
    },
  },

  // ── Projects: create a project task (Brain-only, reviewed write) ───────────
  create_project_task: {
    module: "projects",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await projectTaskPlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      await assertProjectWriteAllowed(tenantId, userId);
      const plan = await projectTaskPlan(params, tenantId);
      const task = await createAdminTaskViaRoute(plan.body, { tenantId });
      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "created",
          record_type: "AdminTask",
          record_id: task._id,
          new_value: `${plan.title} (Project: ${plan.projectName})`,
        });
      } catch (auditErr) {
        console.error("[ai-brain] Project task created but audit log write failed", {
          taskId: task._id,
          errorType: (auditErr as Error)?.name,
        });
      }
      return { resultRef: String(task._id), result: task };
    },
  },

  // ── Manufacturing: create a draft production order (Brain-only, reviewed write) ──
  create_production_order: {
    module: "manufacturing",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await productionOrderCreatePlan(params, tenantId);
      return {
        summary: plan.summary,
        preview: plan.preview,
      };
    },
    async execute(rawParams, tenantId, userId, ctx) {
      await connectDB();
      const caller = await User.findOne({ _id: userId, tenantId }).select("role userRole").lean<any>();
      const role = caller?.userRole || caller?.role;
      const allowedRoles = ["manufacturing", "production-manager", "production-staff", "admin", "master-admin"];
      if (!allowedRoles.includes(role)) {
        throw new CommandActionError("Unauthorized: your role does not have permission to create manufacturing orders.");
      }

      // The key comes only from the executor's ctx. Any key-like value in params (model input) is dropped, and a
      // model-supplied "AI-PLAN-…" source can't match or impersonate one.
      const { idempotencyKey: _k, referenceKey: _r, ...params } = rawParams ?? {};
      if (typeof params.source === "string" && params.source.startsWith("AI-PLAN-")) delete params.source;
      const idempotencyKey = ctx?.idempotencyKey;

      if (idempotencyKey) {
        const lockKey = `${tenantId}:${idempotencyKey}`;
        const inFlight = inFlightProductionOrders.get(lockKey);
        if (inFlight) {
          return await inFlight;
        }
      }

      const runExecute = async () => {
        // Pre-execution read-back reconciliation: prevent duplicate creation on retry or after uncertain outcome
        if (idempotencyKey) {
          const existing = await ManufacturingOrder.findOne({
            tenantId,
            $or: [
              { "miscellaneous.source": `AI-PLAN-${idempotencyKey}` },
              { "demandSource.referenceId": idempotencyKey },
            ],
          }).lean<any>();
          if (existing) {
            return { resultRef: String(existing._id), result: existing };
          }
        }

        const plan = await productionOrderCreatePlan({ ...params, idempotencyKey }, tenantId, userId);
        const created = await createProductionOrderViaRoute(plan.body, { tenantId, userId }, idempotencyKey);
        try {
          await CrmAuditLog.create({
            tenantId,
            user_id: userId,
            action: "created",
            record_type: "ManufacturingOrder",
            record_id: created._id,
            new_value: `Production Order ${created.header?.name || created._id} — ${plan.productName} (${plan.quantity} units, demand_forecast)`,
          });
        } catch (auditErr) {
          console.error("[ai-brain] Manufacturing order created but audit log write failed", {
            orderId: created._id,
            errorType: (auditErr as Error)?.name
          });
        }
        return { resultRef: String(created._id), result: created };
      };

      if (!idempotencyKey) {
        return await runExecute();
      }

      const lockKey = `${tenantId}:${idempotencyKey}`;
      const execPromise = runExecute();
      inFlightProductionOrders.set(lockKey, execPromise);
      try {
        return await execPromise;
      } finally {
        inFlightProductionOrders.delete(lockKey);
      }
    },
  },

  // ── Manufacturing: edit a draft production order (Brain-only, reviewed write) ──
  // Only orders still in Demand / Forecast, and only the no-stock moves out of it (to Production Order, or Cancelled).
  // Material reservation, issue, QC and finishing stay with a person on the Manufacturing screen.
  update_production_order: {
    module: "manufacturing",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await productionOrderUpdatePlan(params, tenantId);
      return { summary: plan.summary, preview: plan.preview };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await productionOrderUpdatePlan(params, tenantId); // re-checked: still Demand / Forecast, references valid
      assertUnchanged(params.expected, plan.doc, `Production order ${plan.orderName}`);
      const updated = await updateProductionOrderViaRoute(plan.orderId, plan.body, { tenantId });
      try {
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "updated", record_type: "ManufacturingOrder", record_id: plan.orderId, new_value: `${plan.orderName}: ${plan.diffs.join("; ")}` });
      } catch (auditErr) {
        console.error("[ai-brain] Production order updated but audit log write failed", { orderId: plan.orderId, errorType: (auditErr as Error)?.name });
      }
      return { resultRef: plan.orderId, result: updated };
    },
  },

  // ── Admin: create / update an admin task (Brain-only, reviewed writes) ──────
  create_admin_task: {
    module: "admin",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await adminTaskPlan(params, tenantId);
      return { summary: `Create admin task "${plan.body.title}"${plan.details.length ? ` (${plan.details.join(", ")})` : ""}.`, preview: plan.preview };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await adminTaskPlan(params, tenantId);
      const task = await createAdminTaskViaRoute(plan.body, { tenantId });
      try {
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "created", record_type: "AdminTask", record_id: task._id, new_value: String(plan.body.title) });
      } catch (auditErr) {
        console.error("[ai-brain] Admin task created but audit log write failed", { taskId: task._id, errorType: (auditErr as Error)?.name });
      }
      return { resultRef: String(task._id), result: task };
    },
  },
  update_admin_task: {
    module: "admin",
    destructive: false,
    brainOnly: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const plan = await adminTaskUpdatePlan(params, tenantId);
      return { summary: `Update admin task "${plan.taskTitle}": ${plan.diffs.join("; ")}.`, preview: plan.preview };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const plan = await adminTaskUpdatePlan(params, tenantId);
      assertUnchanged(params.expected, plan.doc, `Task "${plan.taskTitle}"`);
      const task = await updateAdminTaskViaRoute(plan.taskId, plan.body, { tenantId });
      try {
        await CrmAuditLog.create({ tenantId, user_id: userId, action: "updated", record_type: "AdminTask", record_id: plan.taskId, new_value: `${plan.taskTitle}: ${plan.diffs.join("; ")}` });
      } catch (auditErr) {
        console.error("[ai-brain] Admin task updated but audit log write failed", { taskId: plan.taskId, errorType: (auditErr as Error)?.name });
      }
      return { resultRef: plan.taskId, result: task };
    },
  },

  // ── Sales: update allowlisted contact/tax fields on an existing customer ────
  // Never goes through the customer PATCH route (it $sets the raw body). Writes only CUSTOMER_UPDATE_FIELDS,
  // compare-and-set against the previewed values, then reads back before auditing.
  update_customer: {
    module: "sales",
    destructive: false,
    chat: { does: "change an existing customer's email, phone, mobile, GSTIN or PAN (after the user confirms)", example: "Change Arun's email to arun@gmail.com" },
    async buildPreview(params, tenantId) {
      await connectDB();
      const changes = normalizeCustomerChanges(params?.changes);
      const customer = await resolveCustomerTarget(params, tenantId);
      const diffs = customerDiffs(customer, changes);
      if (!diffs.length) throw new CommandActionError(`Customer "${displayCustomerName(customer)}" already has ${Object.keys(changes).map(f => CUSTOMER_UPDATE_FIELDS[f as CustomerUpdateField].label).join(" and ")} set to that value. Nothing to change.`);
      return {
        summary: `Update customer "${displayCustomerName(customer)}": ${diffs.map(d => `${d.label} from ${d.from ?? "(empty)"} to ${d.to}`).join("; ")}.`,
        preview: { customerId: String(customer._id), customerName: displayCustomerName(customer), changes: diffs },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      // Re-check authorization at execution time, from the database rather than the proposal.
      const caller = await User.findOne({ _id: userId, tenantId }).select("role").lean();
      if (!caller || !["sales", "admin", "master-admin"].includes((caller as any).role)) throw new CommandActionError("Unauthorized: your role cannot update customers.");
      const changes = normalizeCustomerChanges(params?.changes);
      const customer = await resolveCustomerTarget(params, tenantId);
      const diffs = customerDiffs(customer, changes);
      if (!diffs.length) throw new CommandActionError("The customer already has these values; nothing was changed.");
      const expected = params?.expected && typeof params.expected === "object" ? params.expected : undefined;
      // Compare-and-set: if anyone edited these fields since the preview, write nothing.
      const guard: Record<string, unknown> = { _id: customer._id, tenantId };
      for (const d of diffs) {
        const before = expected && d.field in expected ? expected[d.field] : d.from;
        guard[d.path] = before == null || before === "" ? { $in: [null, ""] } : before;
      }
      const $set = Object.fromEntries(diffs.map(d => [d.path, d.to]));
      const updated = await Customer.findOneAndUpdate(guard, { $set }, { new: true, runValidators: true }).lean();
      if (!updated) throw new CommandActionError(`Customer "${displayCustomerName(customer)}" was changed by someone else since this update was proposed, so nothing was updated. Please review and ask again.`);

      const verified: any = await Customer.findOne({ _id: customer._id, tenantId }).lean();
      const mismatch = diffs.find(d => readPath(verified, d.path) !== d.to);
      if (mismatch) throw new CommandActionError(`The update to customer "${displayCustomerName(customer)}" could not be verified after saving (its ${mismatch.label} reads ${readPath(verified, mismatch.path) ?? "(empty)"}), so its outcome is uncertain. Please check the customer record before trying again.`);

      try {
        await CrmAuditLog.insertMany(diffs.map(d => ({ tenantId, user_id: userId, action: "updated", record_type: "Customer", record_id: customer._id, field_name: d.path, old_value: d.from ?? "", new_value: d.to })));
      } catch {
        throw new CommandActionError(`Customer "${displayCustomerName(customer)}" was updated and verified, but the audit record could not be written. Please ask an administrator to record this change.`);
      }
      await safeEmitEvent(tenantId, "master_data.changed", { model: "Customer", id: String(customer._id), tenantId });
      return { resultRef: String(customer._id), result: { customerId: String(customer._id), customerName: displayCustomerName(verified), changes: diffs } };
    },
  },

  // ── Admin: change a user's role (mutation, requires admin confirmation) ─────
  update_user_role: {
    module: "admin",
    destructive: true,
    async buildPreview(params, tenantId) {
      await connectDB();
      const userName = String(params?.userName || params?.name || params?.user || "").trim();
      const roleRaw = String(params?.role || params?.newRole || params?.targetRole || "").trim();

      if (!userName && !params?.userId) throw new CommandActionError("A user name or user ID is required.");
      if (!roleRaw) throw new CommandActionError("A new role is required (e.g. admin, sales-manager, hr-manager).");

      let user: any;
      if (params?.userId) {
        user = await User.findOne({ _id: params.userId, tenantId }).lean();
        if (!user) throw new CommandActionError("User not found.");
      } else {
        const rxExact = new RegExp(`^${escapeRegex(userName)}$`, "i");
        let matches = await User.find({
          tenantId,
          $or: [{ name: rxExact }, { email: rxExact }],
        }).lean();

        if (matches.length === 0) {
          const rxLoose = new RegExp(escapeRegex(userName), "i");
          matches = await User.find({ tenantId, name: rxLoose }).limit(5).lean();
        }

        if (matches.length === 0) {
          throw new CommandActionError(`User "${userName}" was not found in your accessible records.`);
        }
        if (matches.length > 1) {
          const disambig = matches.map((u: any) => `"${u.name}" (${u.email})`).join(", ");
          throw new CommandActionError(`Multiple users match "${userName}": ${disambig}. Please specify the full name or email.`);
        }
        user = matches[0];
      }

      // Normalize role string: "sales manager" -> "sales-manager", "Sales Executive" -> "sales-executive", "Admin" -> "admin"
      const normalizedKey = roleRaw.toLowerCase().replace(/\s+/g, "-");
      const roleOption = getUserRoleOption(normalizedKey) || getUserRoleOption(roleRaw.toLowerCase());
      if (!roleOption || !VALID_USER_ROLES.includes(roleOption.value)) {
        throw new CommandActionError(`"${roleRaw}" is not a recognized role in the organization. Valid roles include: Admin, Sales Manager, HR Manager, Finance Manager, Inventory Manager, Production Manager, CRM Manager, etc.`);
      }

      try {
        const entitlements = await resolveEntitlements(tenantId);
        if (entitlements && entitlements.source !== "permissive_default") {
          if (!isRoleEnabledForModules(roleOption.value, entitlements.modules)) {
            throw new CommandActionError(`The ${roleOption.label} role is not available on this organization's current plan/modules.`);
          }
        }
      } catch (error) {
        // Entitlements check falls through if resolveEntitlements is unavailable — but never swallows its own rejection.
        if (error instanceof CommandActionError) throw error;
      }

      const currentRoleKey = user.userRole || user.role || "user";
      const currentLabel = getUserRoleLabel(currentRoleKey);
      // "from Sales Manager to Admin": if the stated current role is wrong, ask rather than overwrite a role the requester didn't expect.
      const fromRaw = String(params?.fromRole || "").trim();
      if (fromRaw) {
        const fromOption = getUserRoleOption(fromRaw.toLowerCase().replace(/\s+/g, "-")) || getUserRoleOption(fromRaw.toLowerCase());
        if (!fromOption || (fromOption.value !== currentRoleKey && !(user.role === fromOption.module && !user.userRole))) {
          throw new CommandActionError(`User "${user.name}" currently has the role ${currentLabel}, not ${fromRaw}. Please check the request; no change was proposed.`);
        }
      }
      if (currentRoleKey === roleOption.value || (user.role === roleOption.module && !user.userRole)) {
        throw new CommandActionError(`User "${user.name}" already has the role ${roleOption.label}.`);
      }

      return {
        summary: `Change role for user "${user.name}" (${user.email}) from ${currentLabel} to ${roleOption.label}. Explicit confirmation is required to update system access.`,
        preview: {
          userId: String(user._id),
          userName: user.name,
          userEmail: user.email,
          currentRole: currentRoleKey,
          currentRoleLabel: currentLabel,
          proposedRole: roleOption.value,
          proposedRoleLabel: roleOption.label,
          targetModule: roleOption.module,
        },
      };
    },
    async execute(params, tenantId, userId) {
      await connectDB();
      const caller = await User.findOne({ _id: userId, tenantId }).lean();
      if (!caller || !["admin", "master-admin"].includes((caller as any).role)) {
        throw new CommandActionError("Unauthorized: Only administrators have permission to change user roles.");
      }

      const targetUserId = params.userId;
      if (!targetUserId) throw new CommandActionError("User ID is required for execution.");

      const user = await User.findOne({ _id: targetUserId, tenantId });
      if (!user) throw new CommandActionError("User not found.");

      const rawRole = params.proposedRole || params.role || params.newRole;
      const normalizedKey = String(rawRole || "").toLowerCase().replace(/\s+/g, "-");
      const roleOption = getUserRoleOption(normalizedKey) || getUserRoleOption(rawRole);
      if (!roleOption) throw new CommandActionError("Invalid target role.");

      const oldRole = user.userRole || user.role;
      user.role = roleOption.module as any;
      user.userRole = roleOption.value;
      await user.save();

      // Verify before auditing so the audit trail never records a change that did not persist.
      const verified = await User.findOne({ _id: user._id, tenantId }).lean();
      if (!verified || verified.userRole !== roleOption.value) {
        // The save returned but the read-back disagrees (e.g. a concurrent edit): neither success nor failure is certain.
        throw new CommandActionError(`The role change could not be verified after saving (the user's role now reads as ${getUserRoleLabel(verified?.userRole || verified?.role || "unknown")}), so its outcome is uncertain. Check the user's role on the Users page before trying again.`);
      }

      try {
        await CrmAuditLog.create({
          tenantId,
          user_id: userId,
          action: "updated",
          record_type: "User",
          record_id: user._id,
          field_name: "userRole",
          old_value: oldRole,
          new_value: roleOption.value,
        });
      } catch {
        throw new CommandActionError(`The role was changed to ${roleOption.label} and verified, but the audit record could not be written. Please ask an administrator to record this change.`);
      }

      return {
        resultRef: String(user._id),
        result: {
          userId: String(user._id),
          name: user.name,
          userName: user.name,
          oldRole,
          newRole: roleOption.value,
          newRoleLabel: roleOption.label,
        },
      };
    },
  },
};

// ── Customer-update helpers ──────────────────────────────────────────────────
/** Allowlist + validate requested changes with the same rules the customer model and draft flow use. */
export function normalizeCustomerChanges(raw: unknown): Partial<Record<CustomerUpdateField, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CommandActionError("Tell me which customer detail to change (email, phone, mobile, GSTIN or PAN) and the new value.");
  const out: Partial<Record<CustomerUpdateField, string>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(CUSTOMER_UPDATE_FIELDS, key)) throw new CommandActionError(`"${key}" can't be changed by the assistant. I can update a customer's email, phone, mobile, GSTIN or PAN.`);
    const v = typeof value === "string" ? value.trim() : "";
    if (!v) throw new CommandActionError(`Please give the new ${CUSTOMER_UPDATE_FIELDS[key as CustomerUpdateField].label}.`);
    if (key === "email" && !isValidEmail(v)) throw new CommandActionError(`"${v}" is not a valid email address.`);
    if ((key === "phone" || key === "mobile") && !isValidPhone(v)) throw new CommandActionError(`"${v}" is not a valid phone number (it must contain 7–15 digits).`);
    if (key === "gstin" && !validateCustomerGstin(v)) throw new CommandActionError(`"${v}" is not a valid GSTIN.`);
    if (key === "pan" && !validateCustomerPan(v)) throw new CommandActionError(`"${v}" is not a valid PAN.`);
    out[key as CustomerUpdateField] = key === "email" ? v.toLowerCase() : key === "gstin" || key === "pan" ? v.toUpperCase() : v;
  }
  if (!Object.keys(out).length) throw new CommandActionError("Tell me which customer detail to change and the new value.");
  return out;
}

/** By id (tenant-scoped) or by name through the shared resolver, which refuses to guess between several matches. */
async function resolveCustomerTarget(params: any, tenantId: string): Promise<any> {
  if (params?.customerId) {
    if (!mongoose.isValidObjectId(params.customerId)) throw new CommandActionError("Customer not found.");
    const byId = await Customer.findOne({ _id: params.customerId, tenantId }).lean();
    if (!byId) throw new CommandActionError("Customer not found.");
    return byId;
  }
  const name = String(params?.customerName || params?.customer || params?.name || "").trim();
  if (!name) throw new CommandActionError("Which customer should I update?");
  try {
    return await Customer.findOne({ _id: (await resolveCustomerByName(tenantId, name))._id, tenantId }).lean();
  } catch (error) {
    if (error instanceof ErpToolError) throw new CommandActionError(error.message);
    throw error;
  }
}

export function readPath(doc: any, path: string): string | undefined {
  const v = path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
  return v == null || v === "" ? undefined : String(v);
}

function customerDiffs(customer: any, changes: Partial<Record<CustomerUpdateField, string>>) {
  return (Object.entries(changes) as [CustomerUpdateField, string][])
    .map(([field, to]) => ({ field, path: CUSTOMER_UPDATE_FIELDS[field].path, label: CUSTOMER_UPDATE_FIELDS[field].label, from: readPath(customer, CUSTOMER_UPDATE_FIELDS[field].path), to }))
    .filter(d => d.from !== d.to);
}

// ── Invoice helpers ──────────────────────────────────────────────────────────
/** A CRM account in THIS workspace, by id or exact (unique) name. */
async function resolveCrmAccount(params: any, tenantId: string, what: string): Promise<{ _id: unknown; company_name: string }> {
  if (params?.accountId) {
    if (!mongoose.isValidObjectId(params.accountId)) throw new CommandActionError("Account not found in your workspace.");
    const byId: any = await CrmAccount.findOne({ _id: params.accountId, tenantId }).select("company_name").lean();
    if (!byId) throw new CommandActionError("Account not found in your workspace.");
    return byId;
  }
  const nameQ = String(params?.accountName ?? "").trim();
  if (!nameQ) throw new CommandActionError(`Which CRM account is this ${what} for?`);
  const matches: any[] = await CrmAccount.find({ tenantId, company_name: new RegExp(`^${escapeRegex(nameQ)}$`, "i") }).select("company_name").limit(2).lean();
  if (matches.length === 0) throw new CommandActionError(`No CRM account named "${nameQ}" was found in your workspace.`);
  if (matches.length > 1) throw new CommandActionError(`More than one account is named "${nameQ}". Please be more specific.`);
  return matches[0];
}

/**
 * The ONLY body sent to POST /api/crm/contacts from the Brain: allowlisted fields, enums checked against the schema,
 * the account resolved in this workspace. tenantId and createdBy are set by the route from the session.
 */
async function contactBody(params: any, tenantId: string): Promise<{ account: string; body: Record<string, unknown> }> {
  const first = String(params?.first_name ?? "").trim().slice(0, 100);
  const last = String(params?.last_name ?? "").trim().slice(0, 100);
  if (!first || !last) throw new CommandActionError("What is the contact's first and last name?");
  const account = await resolveCrmAccount(params, tenantId, "contact");
  const body: Record<string, unknown> = { first_name: first, last_name: last, account_id: String(account._id) };
  if (params?.email) {
    const email = String(params.email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CommandActionError("The email address doesn't look valid.");
    body.email = email;
  }
  if (params?.mobile) {
    const digits = String(params.mobile).replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) throw new CommandActionError("The mobile number should have 10–15 digits.");
    body.mobile = String(params.mobile).trim().slice(0, 20);
  }
  for (const field of ["role_in_buying", "preferred_communication"]) {
    if (!params?.[field]) continue;
    const allowed: string[] = (CrmContact.schema.path(field) as any).enumValues;
    const value = allowed.find((v) => v.toLowerCase() === String(params[field]).toLowerCase());
    if (!value) throw new CommandActionError(`The contact's ${field.replace(/_/g, " ")} must be one of: ${allowed.join(", ")}.`);
    body[field] = value;
  }
  for (const k of ["designation", "department"]) if (params?.[k]) body[k] = String(params[k]).trim().slice(0, 100);
  for (const k of ["is_primary", "is_decision_maker"]) if (params?.[k] !== undefined) body[k] = params[k] === true;
  return { account: account.company_name, body };
}

/** POST /api/finance/purchase-orders' own arithmetic: line = round2(qty × price); tax = flat 18% of the subtotal. */
const round2 = (n: number) => Number(n.toFixed(2));
export const PURCHASE_ORDER_TAX_RATE = 0.18;

/**
 * The ONLY body sent to POST /api/finance/purchase-orders from the Brain: a supplier and products resolved in THIS
 * workspace, positive quantities and prices. Never name/number, status, received/billed quantities, links or chatter.
 */
async function purchaseOrderBody(params: any, tenantId: string) {
  let supplier: any;
  if (params?.supplierId) {
    if (!mongoose.isValidObjectId(params.supplierId)) throw new CommandActionError("Supplier not found in your workspace.");
    supplier = await Customer.findOne({ _id: params.supplierId, tenantId }).select("header").lean();
    if (!supplier) throw new CommandActionError("Supplier not found in your workspace.");
  } else {
    const nameQ = String(params?.supplierName ?? "").trim();
    if (!nameQ) throw new CommandActionError("Which supplier is this purchase order for?");
    const rx = new RegExp(`^${escapeRegex(nameQ)}$`, "i");
    const matches = await Customer.find({ tenantId, $or: [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }] }).select("header").limit(2).lean();
    if (matches.length === 0) throw new CommandActionError(`No supplier named "${nameQ}" was found in your workspace.`);
    if (matches.length > 1) throw new CommandActionError(`More than one supplier is named "${nameQ}". Please be more specific.`);
    supplier = matches[0];
  }
  const raw: any[] = Array.isArray(params?.lines) ? params.lines.slice(0, 50) : [];
  if (!raw.length) throw new CommandActionError("Which products should the purchase order include (product, quantity and price)?");
  const lines = [];
  for (const l of raw) {
    let product: any;
    if (l?.productId) {
      if (!mongoose.isValidObjectId(l.productId)) throw new CommandActionError("A product was not found in your workspace.");
      product = await Product.findOne({ _id: l.productId, tenantId }).select("header tab_general_information.standard_price tab_general_information.default_code").lean();
    } else {
      const q = String(l?.product ?? "").trim();
      if (!q) throw new CommandActionError("Each line needs a product.");
      const rx = new RegExp(`^${escapeRegex(q)}$`, "i");
      const fields = "header tab_general_information.standard_price tab_general_information.default_code";
      let found: any[] = await Product.find({ tenantId, $or: [{ "header.name": rx }, { "tab_general_information.default_code": rx }] }).select(fields).limit(2).lean();
      if (!found.length) {
        // Everyday wording ("hex bolts M8" for "Hex Bolt M8"): every word, a plural "s" ignored, must be in the name.
        // Accepted only when exactly one product matches; the plan shows its real name before anything is created.
        const words = q.toLowerCase().split(/\s+/).filter(Boolean).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
        found = await Product.find({ tenantId, $and: words.map((w) => ({ "header.name": { $regex: escapeRegex(w), $options: "i" } })) }).select(fields).limit(3).lean();
        if (found.length > 1) throw new CommandActionError(`More than one product matches "${q}": ${found.map((p) => p.header?.name).join(", ")}. Which one?`);
      }
      if (found.length > 1) throw new CommandActionError(`More than one product matches "${q}". Please be more specific.`);
      product = found[0];
      if (!product) throw new CommandActionError(`No product named "${q}" was found in your workspace.`);
    }
    if (!product) throw new CommandActionError("A product was not found in your workspace.");
    if (product.header?.purchase_ok === false) throw new CommandActionError(`"${product.header?.name}" is not marked as purchasable.`);
    const qty = Number(l?.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw new CommandActionError(`The quantity for "${product.header?.name}" must be more than 0.`);
    const given = Number(l?.unitPrice);
    const cost = Number(product.tab_general_information?.standard_price) || 0;
    const fromCost = !(given > 0) && cost > 0;
    const price = given > 0 ? given : cost;
    if (!(price > 0)) throw new CommandActionError(`What is the unit price for "${product.header?.name}"?`);
    lines.push({ productId: String(product._id), name: String(product.header?.name), qty, price, fromCost, subtotal: round2(qty * price) });
  }
  const untaxed = round2(lines.reduce((s, l) => s + l.subtotal, 0));
  const tax = round2(untaxed * PURCHASE_ORDER_TAX_RATE);
  return {
    supplier: displayCustomerName(supplier),
    lines,
    totals: { untaxed, tax, total: round2(untaxed + tax) },
    body: { partnerId: String(supplier._id), orderLines: lines.map((l) => ({ productId: l.productId, name: l.name, productQty: l.qty, priceUnit: l.price })) },
  };
}

/** Receipts still in the human QC/approval flow: their quantities are already claimed against the PO. */
const OPEN_RECEIPT_STATUSES = [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL, DOCUMENT_STATUS.APPROVED];
const RECEIVABLE_PO_STATUSES = [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED];

/**
 * A goods receipt against a purchase order in THIS workspace. Per product: remaining = ordered − received (posted
 * receipts) − awaiting QC (open receipts for this PO). Products not on the PO and over-receipts are refused; the body
 * is built from the PO itself (supplier, PO number, PO products), never from model input.
 */
async function goodsReceiptPlan(params: any, tenantId: string) {
  let po: any;
  if (params?.purchaseOrder) {
    const q = String(params.purchaseOrder).trim();
    po = await PurchaseOrder.findOne({ tenantId, name: new RegExp(`^${escapeRegex(q)}$`, "i") }).lean();
    if (!po) throw new CommandActionError(`No purchase order "${q}" was found in your workspace.`);
  } else if (params?.supplierName) {
    const nameQ = String(params.supplierName).trim();
    const rx = new RegExp(`^${escapeRegex(nameQ)}$`, "i");
    const suppliers = await Customer.find({ tenantId, $or: [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }] }).select("_id").limit(5).lean();
    const open: any[] = suppliers.length ? await PurchaseOrder.find({ tenantId, partnerId: { $in: suppliers.map((s) => s._id) }, status: { $in: RECEIVABLE_PO_STATUSES } }).lean() : [];
    if (!open.length) throw new CommandActionError(`No approved purchase order from "${nameQ}" was found in your workspace.`);
    if (open.length > 1) throw new CommandActionError(`"${nameQ}" has more than one approved purchase order (${open.map((p) => p.name).join(", ")}). Which one are the goods for?`);
    po = open[0];
  } else {
    throw new CommandActionError("Which purchase order are the goods for?");
  }
  if (!RECEIVABLE_PO_STATUSES.includes(po.status)) throw new CommandActionError(`Purchase order ${po.name} is ${String(po.status).replace(/_/g, " ")}; goods can only be received against an approved purchase order.`);
  const supplier: any = await Customer.findOne({ _id: po.partnerId, tenantId }).select("header").lean();

  const openReceipts: any[] = await StockTransfer.find({ tenantId, "header.operationType": "incoming", "header.sourceDocument": po.name, status: { $in: OPEN_RECEIPT_STATUSES } }).select("operations_tab").lean();
  const awaiting = new Map<string, number>();
  for (const r of openReceipts) for (const op of r.operations_tab ?? []) awaiting.set(String(op.productId), (awaiting.get(String(op.productId)) ?? 0) + (Number(op.done) || Number(op.demand) || 0));
  const products = new Map<string, { productId: string; name: string; ordered: number; received: number; awaiting: number; remaining: number }>();
  for (const l of po.orderLines ?? []) {
    const id = String(l.productId);
    const p = products.get(id) ?? { productId: id, name: l.name, ordered: 0, received: 0, awaiting: awaiting.get(id) ?? 0, remaining: 0 };
    p.ordered += Number(l.productQty) || 0;
    p.received += Number(l.receivedQty) || 0;
    products.set(id, p);
  }
  for (const p of products.values()) p.remaining = Math.max(0, p.ordered - p.received - p.awaiting);
  const progress = (p: { ordered: number; received: number; awaiting: number }) => `ordered ${p.ordered}, received ${p.received}${p.awaiting ? `, awaiting QC ${p.awaiting}` : ""}`;

  const want = new Map<string, number>();
  if (params?.receiveAll === true) {
    for (const p of products.values()) if (p.remaining > 0) want.set(p.productId, p.remaining);
    if (!want.size) throw new CommandActionError(`Nothing is left to receive on ${po.name} (${[...products.values()].map((p) => `${p.name}: ${progress(p)}`).join("; ")}).`);
  } else {
    const raw: any[] = Array.isArray(params?.lines) ? params.lines.slice(0, 50) : [];
    if (!raw.length) throw new CommandActionError(`Which items and quantities were received against ${po.name}? (Or say to receive everything still pending.)`);
    for (const l of raw) {
      let p = l?.productId ? products.get(String(l.productId)) : undefined;
      if (!p) {
        const q = String(l?.product ?? "").trim().toLowerCase();
        const list = [...products.values()];
        const words = q.split(/\s+/).filter(Boolean).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
        const exact = list.filter((x) => x.name.toLowerCase() === q);
        const loose = exact.length ? exact : list.filter((x) => words.length > 0 && words.every((w) => x.name.toLowerCase().includes(w)));
        if (loose.length > 1) throw new CommandActionError(`More than one item on ${po.name} matches "${l?.product}": ${loose.map((x) => x.name).join(", ")}. Which one?`);
        p = loose[0];
      }
      if (!p) throw new CommandActionError(`"${l?.product ?? "That item"}" is not on purchase order ${po.name}.`);
      const qty = Number(l?.qty);
      if (!Number.isFinite(qty) || qty <= 0) throw new CommandActionError(`How many of ${p.name} were received?`);
      want.set(p.productId, (want.get(p.productId) ?? 0) + qty);
    }
  }
  const items = [...want].map(([productId, qty]) => {
    const p = products.get(productId)!;
    if (qty > p.remaining) throw new CommandActionError(`Only ${p.remaining} of ${p.name} can still be received on ${po.name} (${progress(p)}). Over-receipts are not allowed.`);
    return { ...p, qty, leftAfter: p.remaining - qty };
  });
  return {
    po: po.name as string,
    supplier: supplier ? displayCustomerName(supplier) : "the supplier",
    items,
    body: {
      header: { operationType: "incoming", partnerId: String(po.partnerId), sourceDocument: po.name, scheduledDate: new Date().toISOString() },
      operations_tab: items.map((i) => ({ productId: i.productId, demand: i.qty, done: i.qty })),
    },
  };
}

/**
 * A stock adjustment for a product in a warehouse in THIS workspace.
 * Resolves product (by ID, code, or name) and warehouse (by ID, code, or name).
 * Validates non-zero delta, meaningful reason, and checks negative-stock guard.
 */
async function stockAdjustmentPlan(params: any, tenantId: string) {
  // 1. Resolve Product
  let product: any;
  if (params?.productId) {
    const id = String(params.productId).trim();
    if (mongoose.isValidObjectId(id)) {
      product = await Product.findOne({ _id: id, tenantId }).select("header.name tab_general_information.default_code allowNegativeStock").lean();
    }
    if (!product) throw new CommandActionError(`No product with ID "${id}" was found in your workspace.`);
  } else if (params?.product) {
    const q = String(params.product).trim();
    if (mongoose.isValidObjectId(q)) {
      product = await Product.findOne({ _id: q, tenantId }).select("header.name tab_general_information.default_code allowNegativeStock").lean();
    }
    if (!product) {
      const rx = new RegExp(`^${escapeRegex(q)}$`, "i");
      product = await Product.findOne({ tenantId, $or: [{ "header.name": rx }, { "tab_general_information.default_code": rx }] }).select("header.name tab_general_information.default_code allowNegativeStock").lean();
    }
    if (!product) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
      const list: any[] = await Product.find({ tenantId }).select("header.name tab_general_information.default_code allowNegativeStock").limit(20).lean();
      const exact = list.filter((p) => p.header?.name?.toLowerCase() === q.toLowerCase() || p.tab_general_information?.default_code?.toLowerCase() === q.toLowerCase());
      const loose = exact.length ? exact : list.filter((p) => words.length > 0 && words.every((w) => p.header?.name?.toLowerCase().includes(w) || p.tab_general_information?.default_code?.toLowerCase().includes(w)));
      if (loose.length > 1) throw new CommandActionError(`More than one product matches "${q}": ${loose.map((p) => p.header?.name).join(", ")}. Which one?`);
      if (loose.length === 1) product = loose[0];
    }
    if (!product) throw new CommandActionError(`No product "${q}" was found in your workspace.`);
  } else {
    throw new CommandActionError("Which product's stock are you adjusting?");
  }

  // 2. Resolve Warehouse
  let warehouse: any;
  if (params?.warehouseId) {
    const id = String(params.warehouseId).trim();
    if (mongoose.isValidObjectId(id)) {
      warehouse = await Warehouse.findOne({ _id: id, tenantId }).select("name warehouseCode").lean();
    }
    if (!warehouse) throw new CommandActionError(`No warehouse with ID "${id}" was found in your workspace.`);
  } else if (params?.warehouse) {
    const q = String(params.warehouse).trim();
    if (mongoose.isValidObjectId(q)) {
      warehouse = await Warehouse.findOne({ _id: q, tenantId }).select("name warehouseCode").lean();
    }
    if (!warehouse) {
      const rx = new RegExp(`^${escapeRegex(q)}$`, "i");
      warehouse = await Warehouse.findOne({ tenantId, $or: [{ name: rx }, { warehouseCode: rx }] }).select("name warehouseCode").lean();
    }
    if (!warehouse) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const list: any[] = await Warehouse.find({ tenantId }).select("name warehouseCode").limit(20).lean();
      const exact = list.filter((w) => w.name?.toLowerCase() === q.toLowerCase() || w.warehouseCode?.toLowerCase() === q.toLowerCase());
      const loose = exact.length ? exact : list.filter((w) => words.length > 0 && words.every((word) => w.name?.toLowerCase().includes(word) || w.warehouseCode?.toLowerCase().includes(word)));
      if (loose.length > 1) throw new CommandActionError(`More than one warehouse matches "${q}": ${loose.map((w) => w.name).join(", ")}. Which one?`);
      if (loose.length === 1) warehouse = loose[0];
    }
    if (!warehouse) throw new CommandActionError(`No warehouse "${q}" was found in your workspace.`);
  } else {
    throw new CommandActionError("Which warehouse is this stock adjustment for?");
  }

  // 3. Validate Quantity
  const delta = Number(params?.quantity);
  if (!Number.isFinite(delta) || delta === 0) {
    throw new CommandActionError("Adjustment quantity must be a non-zero number (positive to add stock, negative to reduce).");
  }

  // 4. Validate Reason
  const reason = String(params?.reason ?? "").trim();
  if (!reason || reason.length < 3) {
    throw new CommandActionError("A reason is required for stock adjustments (e.g. 'Physical inventory count discrepancy' or 'Damaged stock write-off').");
  }

  // 5. Check Negative Stock
  const currentStock = await getOnHandQuantity(tenantId, String(product._id));
  const resultingStock = currentStock + delta;
  const guard = await checkNegativeStockGuard(tenantId, String(product._id), delta);
  if (guard.ok === false) {
    throw new CommandActionError(guard.message);
  }

  const prodName = product.header?.name || "Product";
  const whName = warehouse.name || warehouse.warehouseCode || "Warehouse";
  const sign = delta > 0 ? `+${delta}` : `${delta}`;

  return {
    prodName,
    whName,
    sign,
    reason,
    delta,
    currentStock,
    resultingStock,
    summary: `Adjust stock for "${prodName}" in warehouse "${whName}": Current tenant-wide stock ${currentStock}, adjustment ${sign}, Projected tenant-wide stock ${resultingStock}. Warehouse "${whName}" is recorded as the adjustment's tracking location, not independently stock-validated (inventory availability is managed tenant-wide). Reason: "${reason}".`,
    preview: {
      product: prodName,
      productId: String(product._id),
      warehouse: whName,
      warehouseId: String(warehouse._id),
      warehouseTrackingLocationNote: `Warehouse "${whName}" is recorded as the adjustment's tracking location, not independently stock-validated (inventory availability is managed tenant-wide).`,
      "Current tenant-wide stock": currentStock,
      currentTenantWideStock: currentStock,
      currentStock,
      adjustmentQuantity: delta,
      "Projected tenant-wide stock": resultingStock,
      projectedTenantWideStock: resultingStock,
      resultingStock,
      reason,
    },
    body: {
      productId: String(product._id),
      quantity: delta,
      type: "adjustment",
      reference: `ADJ-${(product.tab_general_information?.default_code || prodName).replace(/[^a-zA-Z0-9]/g, "").slice(0, 10).toUpperCase() || "STOCK"}-${Date.now().toString().slice(-6)}`,
      notes: reason,
      warehouse: whName,
    },
  };
}

/** Same totals inputs POST /api/sales/sales-orders uses (no extra discount, no TDS/TCS), so the plan shows what is saved. */
const salesOrderTotals = (lineItems: ReturnType<typeof normalizeInvoiceLines>) =>
  computeInvoiceTotals({ lineItems, extraDiscount: 0, extraDiscountMode: "amount", tdsRate: 0, tcsRate: 0 } as any);

/** Cryptographic SHA-256 state signature of quotation version, expiry, total, and items to detect state changes between acknowledgement and execution. */
export function computeQuotationStateSignature(quote: any): string {
  const expiry = quote.expiryDate ? new Date(quote.expiryDate).toISOString().slice(0, 10) : "none";
  const amount = Number(quote.totalAmount || 0).toFixed(2);
  const items = Array.isArray(quote.lineItems) ? quote.lineItems.length : 0;
  const version = quote.version || 1;
  const payload = `${quote.tenantId}:${quote._id}:${version}:${expiry}:${amount}:${items}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** Validates consistency between an existing Sales Order and source SalesQuotation before state reconciliation. */
export function validateReconciliationConsistency(quote: any, existingOrder: any): { valid: boolean; reason?: string } {
  if (String(existingOrder.tenantId) !== String(quote.tenantId)) {
    return { valid: false, reason: "tenant ownership mismatch" };
  }
  if (String(existingOrder.quoteId) !== String(quote._id)) {
    return { valid: false, reason: "quotation ID mismatch" };
  }
  if (existingOrder.quoteNumber && quote.quoteNumber && String(existingOrder.quoteNumber).trim() !== String(quote.quoteNumber).trim()) {
    return { valid: false, reason: `quotation number mismatch ("${existingOrder.quoteNumber}" vs "${quote.quoteNumber}")` };
  }
  if (String(existingOrder.header?.partnerId) !== String(quote.customerId)) {
    return { valid: false, reason: `customer mismatch (order partner "${existingOrder.header?.partnerId}" vs quote customer "${quote.customerId}")` };
  }
  const orderTotal = Number(existingOrder.totals?.amountTotal ?? existingOrder.totalAmount ?? 0);
  const quoteTotal = Number(quote.totalAmount || 0);
  if (Math.abs(orderTotal - quoteTotal) > 0.01) {
    return { valid: false, reason: `financial total mismatch (order total ₹${orderTotal.toFixed(2)} vs quote total ₹${quoteTotal.toFixed(2)})` };
  }
  const orderStatus = existingOrder.salesOrderStatus || existingOrder.status;
  const isValidStatus = existingOrder.salesOrderStatus === "confirmed" || existingOrder.status === "approved";
  if (!isValidStatus) {
    return { valid: false, reason: `order lifecycle status is "${orderStatus}" (expected confirmed/approved)` };
  }
  return { valid: true };
}

/** Resolves an existing quotation in the current workspace by id or quoteNumber. */
async function resolveQuoteTarget(params: any, tenantId: string): Promise<any> {
  if (params?.quoteId) {
    if (!mongoose.isValidObjectId(params.quoteId)) throw new CommandActionError("Quotation not found.");
    const byId = await SalesQuotation.findOne({ _id: params.quoteId, tenantId });
    if (!byId) throw new CommandActionError("Quotation not found in your workspace.");
    return byId;
  }
  const quoteNumber = String(params?.quoteNumber || params?.number || params?.reference || "").trim();
  if (quoteNumber) {
    const byNum = await SalesQuotation.findOne({ quoteNumber, tenantId });
    if (!byNum) throw new CommandActionError(`Quotation "${quoteNumber}" not found in your workspace.`);
    return byNum;
  }
  throw new CommandActionError("Quotation ID or quote number is required.");
}

/**
 * The ONLY body sent to POST /api/crm/opportunities from the Brain: allowlisted fields, validated against the schema,
 * with the account resolved inside this workspace. tenantId, createdBy and owner are set by the route from the session.
 */
async function opportunityBody(params: any, tenantId: string): Promise<{ account: string; body: Record<string, unknown> }> {
  const dealName = String(params?.deal_name ?? params?.name ?? "").trim().slice(0, 200);
  if (!dealName) throw new CommandActionError("What should the opportunity be called?");
  const account = await resolveCrmAccount(params, tenantId, "opportunity");
  const body: Record<string, unknown> = { deal_name: dealName, account_id: String(account._id) };
  if (params?.amount !== undefined) {
    const amount = Number(params.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new CommandActionError("The amount must be a positive number.");
    body.amount = amount;
  }
  if (params?.stage) {
    const stages: string[] = (CrmOpportunity.schema.path("stage") as any).enumValues;
    const stage = stages.find((s) => s.toLowerCase() === String(params.stage).toLowerCase());
    if (!stage) throw new CommandActionError(`Stage must be one of: ${stages.join(", ")}.`);
    body.stage = stage;
  }
  if (params?.probability !== undefined) {
    const p = Number(params.probability);
    if (!Number.isFinite(p) || p < 0 || p > 100) throw new CommandActionError("Probability must be between 0 and 100.");
    body.probability = p;
  }
  if (params?.priority) {
    const priority = ["Low", "Medium", "High"].find((x) => x.toLowerCase() === String(params.priority).toLowerCase());
    if (!priority) throw new CommandActionError("Priority must be Low, Medium or High.");
    body.priority = priority;
  }
  if (params?.expected_close_date) {
    const d = String(params.expected_close_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(new Date(d).getTime())) throw new CommandActionError("The expected close date must be a date (YYYY-MM-DD).");
    body.expected_close_date = d;
  }
  for (const k of ["next_action", "notes", "source"]) if (params?.[k]) body[k] = String(params[k]).slice(0, 500);
  return { account: account.company_name, body };
}

/**
 * The ONLY body sent to POST /api/crm/accounts from the Brain: allowlisted fields, enums checked against the schema.
 * tenantId, createdBy and owner are set by the route from the session; scores, values and tags are never set here.
 */
function accountBody(params: any): Record<string, unknown> {
  const companyName = String(params?.company_name ?? params?.name ?? "").trim().slice(0, 200);
  if (!companyName) throw new CommandActionError("What is the account's company name?");
  const body: Record<string, unknown> = { company_name: companyName };
  for (const field of ["type", "size", "segment"]) {
    if (!params?.[field]) continue;
    const allowed: string[] = (CrmAccount.schema.path(field) as any).enumValues;
    const value = allowed.find((v) => v.toLowerCase() === String(params[field]).toLowerCase());
    if (!value) throw new CommandActionError(`The account ${field} must be one of: ${allowed.join(", ")}.`);
    body[field] = value;
  }
  if (params?.website) {
    const website = String(params.website).trim();
    if (/\s/.test(website) || !/\.[a-z]{2,}/i.test(website)) throw new CommandActionError("The website doesn't look like a web address.");
    body.website = website.slice(0, 200);
  }
  if (params?.tax_id) {
    const taxId = String(params.tax_id).trim().toUpperCase();
    if (!/^[A-Z0-9]{5,20}$/.test(taxId)) throw new CommandActionError("The tax id (GSTIN) should be 5–20 letters and digits.");
    body.tax_id = taxId;
  }
  for (const k of ["industry", "source"]) if (params?.[k]) body[k] = String(params[k]).trim().slice(0, 100);
  for (const k of ["billing_address", "shipping_address"]) if (params?.[k]) body[k] = String(params[k]).trim().slice(0, 500);
  return body;
}

async function resolveCustomer(params: any, tenantId: string): Promise<Record<string, unknown>> {
  if (params?.customerId) {
    const byId = await Customer.findOne({ _id: params.customerId, tenantId }).lean();
    if (!byId) throw new CommandActionError("Customer not found.");
    return { ...(byId as any), __name: (byId as any).header?.name };
  }
  const nameQ = String(params?.customerName || params?.customer || params?.name || "").trim();
  if (!nameQ) throw new CommandActionError("A customer is required for an invoice. Tell me the customer name.");
  const rx = new RegExp(`^${escapeRegex(nameQ)}$`, "i");
  const matches = await Customer.find({
    tenantId,
    $or: [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }],
  }).limit(2).lean();
  if (matches.length === 0) throw new CommandActionError(`No customer named "${nameQ}" found. Create the customer first, then try again.`);
  if (matches.length > 1) throw new CommandActionError(`Multiple customers match "${nameQ}". Please be more specific.`);
  return { ...(matches[0] as any), __name: (matches[0] as any).header?.name };
}

export function normalizeInvoiceLines(params: any): { name: string; qty: number; unitPrice: number; discount: number; discountMode: "percent" | "amount"; taxRate: number; hsn?: string }[] {
  const raw = Array.isArray(params?.lineItems) ? params.lineItems : Array.isArray(params?.items) ? params.items : [];
  const lines = raw
    .map((li: any) => {
      const name = String(li?.name || li?.item || li?.description || "").trim();
      const qty = Number(li?.qty ?? li?.quantity ?? 1);
      const unitPrice = Number(li?.unitPrice ?? li?.price ?? li?.rate ?? 0);
      return {
        name, qty, unitPrice,
        discount: Number(li?.discount ?? 0),
        discountMode: (li?.discountMode === "amount" ? "amount" : "percent") as "percent" | "amount",
        taxRate: Number(li?.taxRate ?? li?.gst ?? 0),
        hsn: li?.hsn ? String(li.hsn) : undefined,
      };
    });
  const issues = validateQuoteInput({ lineItems: lines });
  if (issues.length) throw new CommandActionError(issues.join(" "));
  if (lines.some(line => line.qty < 1)) throw new CommandActionError("Invoice quantity must be at least 1.");
  return lines;
}

// ── Journal-entry helpers ────────────────────────────────────────────────────
const JOURNAL_TYPES = ["sale", "purchase", "cash", "bank", "general"];
function journalTypeFrom(params: any): string {
  const t = String(params?.journalType ?? "").toLowerCase();
  return JOURNAL_TYPES.includes(t) ? t : "general";
}
function journalNarration(params: any): string {
  const n = String(params?.narration || params?.name || params?.description || params?.memo || "").trim();
  return n || "Journal entry";
}

export async function journalEntryPlan(params: any, tenantId: string) {
  const { lines, totalDebit, totalCredit } = await resolveJournalLines(params, tenantId);
  if (Math.abs(totalDebit - totalCredit) > 0.001) {
    throw new CommandActionError(`The entry is not balanced: debits ₹${totalDebit} ≠ credits ₹${totalCredit}.`);
  }
  const narration = journalNarration(params);
  const journalType = journalTypeFrom(params);
  const date = params?.date ? new Date(params.date) : new Date();
  if (Number.isNaN(date.getTime())) {
    throw new CommandActionError("Invalid date provided for journal entry.");
  }

  const lineDetails = lines
    .map((l) => `${l.__accountName}: ${l.debit > 0 ? `Dr ₹${l.debit.toLocaleString("en-IN")}` : `Cr ₹${l.credit.toLocaleString("en-IN")}`}${l.label ? ` (${l.label})` : ""}`)
    .join("; ");

  const body = {
    header: {
      name: `AI-JV-${Date.now()}`,
      ref: narration,
      journalType,
      date,
    },
    lineIds: lines.map((l) => ({
      accountId: l.accountId,
      debit: l.debit,
      credit: l.credit,
      label: l.label,
    })),
    totals: {
      currencyId: "INR",
      amountUntaxed: totalDebit,
      amountTax: 0,
      amountTotal: totalDebit,
    },
    status: DOCUMENT_STATUS.DRAFT,
    voucherStatus: VOUCHER_STATUS.DRAFT,
    voucherType: VOUCHER_TYPE.JOURNAL,
  };

  return {
    lines,
    totalDebit,
    totalCredit,
    narration,
    journalType,
    body,
    summary: `Create a DRAFT journal entry "${narration}": ${lineDetails}. Balanced (Total Dr ₹${totalDebit.toLocaleString("en-IN")} = Total Cr ₹${totalCredit.toLocaleString("en-IN")}). Saved as a draft for human review; nothing is posted to the ledger until posted in Finance.`,
    preview: {
      narration,
      journalType,
      date: date.toISOString().slice(0, 10),
      lines: lines.map((l) => ({ account: l.__accountName, debit: l.debit, credit: l.credit, label: l.label })),
      totalDebit,
      totalCredit,
      balanced: true,
      status: "draft",
    },
  };
}

async function resolveJournalLines(params: any, tenantId: string) {
  const raw = Array.isArray(params?.lines) ? params.lines : [];
  if (raw.length < 2) throw new CommandActionError("A journal entry needs at least two lines (a debit and a credit).");

  const lines: { accountId: any; debit: number; credit: number; label?: string; __accountName: string }[] = [];
  for (const l of raw) {
    const accId = l?.accountId ? String(l.accountId).trim() : (mongoose.Types.ObjectId.isValid(String(l?.account || "")) && String(l?.account).length === 24 ? String(l.account).trim() : undefined);
    const accName = String(l?.account || l?.accountName || l?.ledger || "").trim();
    if (!accId && !accName) throw new CommandActionError("Every journal line needs a ledger/account name.");
    const acc = await resolveAccount(accId ? { accountId: accId } : { name: accName }, tenantId, { requireActive: true });
    const debit = Math.round((Number(l?.debit ?? 0) || 0) * 100) / 100;
    const credit = Math.round((Number(l?.credit ?? 0) || 0) * 100) / 100;
    if (debit < 0 || credit < 0) throw new CommandActionError("Debit and credit amounts cannot be negative.");
    if (debit === 0 && credit === 0) throw new CommandActionError(`Line for "${accName || accId}" has neither a debit nor a credit amount.`);
    if (debit > 0 && credit > 0) throw new CommandActionError(`Line for "${accName || accId}" cannot be both a debit and a credit.`);
    lines.push({ accountId: (acc as any)._id, debit, credit, label: l?.label || undefined, __accountName: (acc as any).name || (acc as any).accountName || (acc as any).code || accName });
  }

  const totalDebit = Math.round(lines.reduce((s, l) => s + l.debit, 0) * 100) / 100;
  const totalCredit = Math.round(lines.reduce((s, l) => s + l.credit, 0) * 100) / 100;
  if (totalDebit <= 0) throw new CommandActionError("The journal entry total must be greater than zero.");
  if (totalDebit !== totalCredit) throw new CommandActionError(`The entry is not balanced: debits ₹${totalDebit} ≠ credits ₹${totalCredit}.`);
  return { lines, totalDebit, totalCredit };
}

/** Resolve a ledger/account by id or (fuzzy, unique) name for finance actions. */
// requireActive: journal lines only. delete_ledger must still find a deactivated (unused) ledger, as before.
async function resolveAccount(params: any, tenantId: string, opts: { requireActive?: boolean } = {}): Promise<Record<string, unknown>> {
  if (params?.accountId) {
    if (!mongoose.isValidObjectId(String(params.accountId))) throw new CommandActionError("Ledger not found.");
    const byId = await Account.findOne({ _id: params.accountId, tenantId }).lean();
    if (!byId) throw new CommandActionError("Ledger not found.");
    if (opts.requireActive && ((byId as any).isActive === false || (byId as any).status === "inactive")) {
      const name = (byId as any).name || (byId as any).accountName || (byId as any).code || params.accountId;
      throw new CommandActionError(`Ledger "${name}" is inactive.`);
    }
    return byId as any;
  }
  const nameQ = String(params?.name || params?.ledgerName || params?.accountName || "").trim();
  if (!nameQ) throw new CommandActionError("A ledger name is required.");
  const rx = new RegExp(`^${escapeRegex(nameQ)}$`, "i");
  const matches = await Account.find({
    tenantId,
    $or: [{ name: rx }, { accountName: rx }, { code: rx }, { accountCode: rx }],
  }).limit(2).lean();
  if (matches.length === 0) throw new CommandActionError(`No ledger named "${nameQ}" found.`);
  if (matches.length > 1) throw new CommandActionError(`Multiple ledgers match "${nameQ}". Please be more specific.`);
  const acc = matches[0] as any;
  if (opts.requireActive && (acc.isActive === false || acc.status === "inactive")) {
    const name = acc.name || acc.accountName || acc.code || nameQ;
    throw new CommandActionError(`Ledger "${name}" is inactive.`);
  }
  return acc;
}

export async function leaveRequestPlan(params: any, tenantId: string) {
  // 1. Resolve employee within authenticated tenant
  const employee = await resolveEmployee(params, tenantId);
  const employeeId = String(employee._id);
  const employeeName = `${employee.firstName || ""} ${employee.lastName || ""}`.trim() || employee.employeeCode;
  const employeeCode = employee.employeeCode;

  // 2. Validate leaveType
  const rawType = String(params?.leaveType || "").toLowerCase().trim();
  const validTypes = ["casual", "sick", "earned", "unpaid"] as const;
  if (!rawType || !validTypes.includes(rawType as any)) {
    throw new CommandActionError("Leave type must be one of: casual, sick, earned, or unpaid.");
  }
  const leaveType = rawType as typeof validTypes[number];

  // 3. Validate dates and duration
  const startRaw = params?.startDate ? String(params.startDate).trim() : "";
  if (!startRaw) throw new CommandActionError("A valid start date (YYYY-MM-DD) is required.");
  const start = new Date(startRaw);
  if (Number.isNaN(start.getTime())) throw new CommandActionError(`Invalid start date: "${startRaw}". Expected format: YYYY-MM-DD.`);

  const endRaw = params?.endDate ? String(params.endDate).trim() : startRaw;
  const end = new Date(endRaw);
  if (Number.isNaN(end.getTime())) throw new CommandActionError(`Invalid end date: "${endRaw}". Expected format: YYYY-MM-DD.`);

  if (end.getTime() < start.getTime()) {
    throw new CommandActionError(`End date (${endRaw}) cannot be earlier than start date (${startRaw}).`);
  }

  // Calculate totalDays: matching existing ERP logic (inclusive days)
  const totalDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;
  if (totalDays < 1) {
    throw new CommandActionError("Leave duration must be at least 1 day.");
  }

  // 4. No duplicate or overlapping request: a pending or approved leave already covering any of these days.
  const overlap: any = await LeaveRequest.findOne({ tenantId, employeeId: employee._id, status: { $in: ["pending", "approved"] }, startDate: { $lte: end }, endDate: { $gte: start } })
    .select("leaveType status startDate endDate").lean();
  if (overlap) {
    const d = (x: Date) => new Date(x).toISOString().slice(0, 10);
    throw new CommandActionError(`${employeeName} already has ${overlap.status} ${overlap.leaveType} leave from ${d(overlap.startDate)} to ${d(overlap.endDate)}, which overlaps these dates.`);
  }

  // 5. Validate leave balance. Balances are deducted only on approval, so days already requested in pending requests of
  // this type are not available again (the approval route clamps at 0 rather than refusing an overdraw).
  const balanceKey = leaveType as keyof typeof employee.leaveBalance;
  const balance = employee.leaveBalance?.[balanceKey] ?? 0;
  const [pendingAgg] = leaveType === "unpaid" ? [] : await LeaveRequest.aggregate([
    { $match: { tenantId, employeeId: employee._id, leaveType, status: "pending" } },
    { $group: { _id: null, days: { $sum: "$totalDays" } } },
  ]);
  const pendingDays = Number(pendingAgg?.days) || 0;
  const available = Math.max(0, balance - pendingDays);
  if (leaveType !== "unpaid" && available < totalDays) {
    throw new CommandActionError(
      `Insufficient ${leaveType} leave balance for ${employeeName}. Available: ${available} day(s)${pendingDays ? ` (${balance} balance − ${pendingDays} already requested in pending requests)` : ""}, Requested: ${totalDays} day(s).`
    );
  }
  const projectedRemaining = leaveType === "unpaid" ? available : available - totalDays;

  // 6. Validate reason
  const reason = String(params?.reason || "").trim();
  if (!reason || reason.length < 3) {
    throw new CommandActionError("A meaningful reason or note is required for the leave request (at least 3 characters).");
  }

  const startDateStr = start.toISOString().slice(0, 10);
  const endDateStr = end.toISOString().slice(0, 10);
  const dateRange = startDateStr === endDateStr ? startDateStr : `${startDateStr} to ${endDateStr}`;

  const body = {
    employeeId,
    leaveType,
    startDate: startDateStr,
    endDate: endDateStr,
    totalDays,
    reason,
  };

  const summary = `Create a leave request for ${employeeName} (${employeeCode}): ${totalDays} day(s) of ${leaveType} leave (${dateRange}). Available ${leaveType} balance: ${available} day(s) (projected remaining after approval: ${projectedRemaining} day(s)). Reason: "${reason}". Saved as "pending" for manager approval; leave balance is not deducted until approved.`;

  const preview = {
    "Employee": `${employeeName} (${employeeCode})`,
    "Leave Type": leaveType,
    "Start Date": startDateStr,
    "End Date": endDateStr,
    "Duration (Days)": totalDays,
    "Available Balance": `${available} day(s)`,
    "Projected Remaining (if approved)": `${projectedRemaining} day(s)`,
    "Reason": reason,
    "Status": "pending",
    "Approval Notice": "This leave request will be created in 'pending' status. It must be approved by an HR manager on the Leave screen before leave balance is deducted.",
  };

  return {
    employeeId,
    employeeName,
    employeeCode,
    leaveType,
    startDate: startDateStr,
    endDate: endDateStr,
    dateRange,
    totalDays,
    available,
    projectedRemaining,
    reason,
    body,
    summary,
    preview,
  };
}

/** Resolve an employee by ID, employeeCode, email, or name within the authenticated tenant. */
export async function resolveEmployee(params: any, tenantId: string) {
  // If employeeId is directly provided
  if (params?.employeeId) {
    const id = String(params.employeeId).trim();
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new CommandActionError("Invalid employee ID provided.");
    }
    const emp = await Employee.findOne({ _id: id, tenantId }).lean<any>();
    if (!emp) throw new CommandActionError("Employee not found in your workspace.");
    if (emp.lifecycleStatus === "exited" || emp.status === "inactive") {
      const name = `${emp.firstName || ""} ${emp.lastName || ""}`.trim() || emp.employeeCode;
      throw new CommandActionError(`Employee "${name}" (${emp.employeeCode}) is inactive or exited.`);
    }
    return emp;
  }

  const query = String(params?.employee || params?.employeeCode || params?.name || "").trim();
  if (!query) {
    throw new CommandActionError("Which employee is this leave request for? Please provide their name or employee code.");
  }

  // If query is 24-hex string and valid ObjectId
  if (mongoose.Types.ObjectId.isValid(query) && query.length === 24) {
    const byId = await Employee.findOne({ _id: query, tenantId }).lean<any>();
    if (byId) {
      if (byId.lifecycleStatus === "exited" || byId.status === "inactive") {
        const name = `${byId.firstName || ""} ${byId.lastName || ""}`.trim() || byId.employeeCode;
        throw new CommandActionError(`Employee "${name}" (${byId.employeeCode}) is inactive or exited.`);
      }
      return byId;
    }
  }

  const rx = new RegExp(escapeRegex(query), "i");
  const words = query.split(/\s+/).filter(Boolean).map((w) => new RegExp(escapeRegex(w), "i"));

  const matches = await Employee.find({
    tenantId,
    $or: [
      { employeeCode: { $regex: new RegExp(`^${escapeRegex(query)}$`, "i") } },
      { email: { $regex: new RegExp(`^${escapeRegex(query)}$`, "i") } },
      words.length >= 2
        ? { $and: [{ firstName: words[0] }, { lastName: words[1] }] }
        : { $or: [{ firstName: rx }, { lastName: rx }, { employeeCode: rx }] },
    ],
  }).limit(5).lean<any[]>();

  if (!matches.length) {
    throw new CommandActionError(`No employee matching "${query}" was found in your workspace.`);
  }

  // Exact code match disambiguation
  const exactCode = matches.find((m) => m.employeeCode.toLowerCase() === query.toLowerCase());
  const chosen = exactCode || (matches.length === 1 ? matches[0] : null);

  if (!chosen) {
    const names = matches.map((m) => `${m.firstName} ${m.lastName} (${m.employeeCode})`).join(", ");
    throw new CommandActionError(`Multiple employees match "${query}" (${names}). Please specify the exact employee code.`);
  }

  if (chosen.lifecycleStatus === "exited" || chosen.status === "inactive") {
    const name = `${chosen.firstName || ""} ${chosen.lastName || ""}`.trim() || chosen.employeeCode;
    throw new CommandActionError(`Employee "${name}" (${chosen.employeeCode}) is inactive or exited.`);
  }

  return chosen;
}

/** Resolve a User (owner/member) by ID, email, or name within the authenticated tenant. */
export async function resolveProjectUser(query: unknown, tenantId: string) {
  const str = String(query || "").trim();
  if (!str) throw new CommandActionError("A user name, email, or ID is required.");

  if (mongoose.isValidObjectId(str)) {
    const user = await User.findOne({ _id: str, tenantId }).select("name email role").lean<any>();
    if (user) return user;
  }

  const rx = new RegExp(`^${escapeRegex(str)}$`, "i");
  let user = await User.findOne({ tenantId, email: rx }).select("name email role").lean<any>();
  if (!user) {
    user = await User.findOne({ tenantId, name: rx }).select("name email role").lean<any>();
  }
  if (!user) {
    const matches = await User.find({ tenantId, name: new RegExp(escapeRegex(str), "i") }).select("name email role").limit(5).lean<any[]>();
    if (matches.length === 1) user = matches[0];
    else if (matches.length > 1) {
      const names = matches.map((m) => `${m.name} (${m.email})`).join(", ");
      throw new CommandActionError(`Multiple users match "${str}" (${names}). Please specify their exact email.`);
    }
  }

  if (!user) {
    throw new CommandActionError(`User "${str}" not found in your workspace.`);
  }
  return user;
}

/** Resolve target Project within authenticated tenant. */
export async function resolveProjectTarget(params: any, tenantId: string) {
  if (params?.projectId) {
    const id = String(params.projectId).trim();
    if (!mongoose.isValidObjectId(id)) throw new CommandActionError("Invalid project ID provided.");
    const proj = await Project.findOne({ _id: id, tenantId }).lean<any>();
    if (!proj) throw new CommandActionError("Project not found in your workspace.");
    return proj;
  }

  const query = String(params?.project || params?.name || params?.projectName || "").trim();
  if (!query) throw new CommandActionError("Which project would you like to update? Please provide a project name or ID.");

  if (mongoose.isValidObjectId(query)) {
    const byId = await Project.findOne({ _id: query, tenantId }).lean<any>();
    if (byId) return byId;
  }

  const exactMatches = await Project.find({ tenantId, name: new RegExp(`^${escapeRegex(query)}$`, "i") }).lean<any[]>();
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    throw new CommandActionError(`Multiple projects named "${query}" found. Please specify by project ID.`);
  }

  const partialMatches = await Project.find({ tenantId, name: new RegExp(escapeRegex(query), "i") }).limit(5).lean<any[]>();
  if (partialMatches.length === 0) {
    throw new CommandActionError(`No project matching "${query}" was found in your workspace.`);
  }
  if (partialMatches.length === 1) return partialMatches[0];

  const names = partialMatches.map((p) => `"${p.name}" (ID: ${p._id})`).join(", ");
  throw new CommandActionError(`Multiple projects match "${query}": ${names}. Please specify the project ID or exact name.`);
}

export async function projectCreatePlan(params: any, tenantId: string, callerUserId?: string) {
  const rawName = String(params?.name || params?.projectName || "").trim();
  if (!rawName || rawName.length < 2) {
    throw new CommandActionError("A project name is required (at least 2 characters).");
  }
  if (rawName.length > 120) {
    throw new CommandActionError("Project name cannot exceed 120 characters.");
  }
  const name = rawName;

  // Duplicate name warning check
  const duplicate = await Project.findOne({ tenantId, name: new RegExp(`^${escapeRegex(name)}$`, "i") }).lean<any>();

  const description = params?.description ? String(params.description).trim().slice(0, 2000) : undefined;

  // Status validation
  const validStatuses = ["planning", "active", "on_hold", "completed", "cancelled"] as const;
  const rawStatus = params?.status ? String(params.status).toLowerCase().trim() : "planning";
  if (!validStatuses.includes(rawStatus as any)) {
    throw new CommandActionError(`Invalid project status "${params?.status}". Allowed values: ${validStatuses.join(", ")}.`);
  }
  const status = rawStatus as typeof validStatuses[number];

  // Priority validation
  const validPriorities = ["Low", "Medium", "High"] as const;
  let priority: "Low" | "Medium" | "High" = "Medium";
  if (params?.priority) {
    const rawPriority = String(params.priority).trim();
    const matched = validPriorities.find((p) => p.toLowerCase() === rawPriority.toLowerCase());
    if (!matched) {
      throw new CommandActionError(`Invalid priority "${params?.priority}". Allowed values: Low, Medium, High.`);
    }
    priority = matched;
  }

  // Progress validation
  let progress = 0;
  if (params?.progress !== undefined && params?.progress !== null && params?.progress !== "") {
    const num = Number(params.progress);
    if (Number.isNaN(num) || num < 0 || num > 100) {
      throw new CommandActionError("Project progress must be a number between 0 and 100.");
    }
    progress = Math.round(num);
  }

  // Dates validation
  let startDate: string | undefined;
  let dueDate: string | undefined;
  if (params?.startDate) {
    const d = new Date(String(params.startDate).trim());
    if (Number.isNaN(d.getTime())) throw new CommandActionError(`Invalid start date: "${params.startDate}". Expected format: YYYY-MM-DD.`);
    startDate = d.toISOString().slice(0, 10);
  }
  if (params?.dueDate) {
    const d = new Date(String(params.dueDate).trim());
    if (Number.isNaN(d.getTime())) throw new CommandActionError(`Invalid due date: "${params.dueDate}". Expected format: YYYY-MM-DD.`);
    dueDate = d.toISOString().slice(0, 10);
  }
  if (startDate && dueDate && new Date(dueDate).getTime() < new Date(startDate).getTime()) {
    throw new CommandActionError(`Due date (${dueDate}) cannot be earlier than start date (${startDate}).`);
  }

  // Resolve Owner
  let ownerId: string | undefined;
  let ownerDisplay: string = "Current User (Project Owner)";
  if (params?.owner || params?.ownerId) {
    const ownerUser = await resolveProjectUser(params.owner || params.ownerId, tenantId);
    ownerId = String(ownerUser._id);
    ownerDisplay = `${ownerUser.name || ownerUser.email} (${ownerUser.email})`;
  } else if (callerUserId && mongoose.isValidObjectId(callerUserId)) {
    ownerId = callerUserId;
    const caller = await User.findOne({ _id: callerUserId, tenantId }).select("name email").lean<any>();
    if (caller) ownerDisplay = `${caller.name || caller.email} (${caller.email})`;
  }

  // Resolve Members
  const memberIds: string[] = [];
  const memberDisplays: string[] = [];
  if (params?.members) {
    const rawMembers = Array.isArray(params.members)
      ? params.members
      : String(params.members).split(",").map((s: string) => s.trim()).filter(Boolean);
    for (const m of rawMembers) {
      const u = await resolveProjectUser(m, tenantId);
      const uid = String(u._id);
      if (!memberIds.includes(uid)) {
        memberIds.push(uid);
        memberDisplays.push(`${u.name || u.email} (${u.email})`);
      }
    }
  }

  const body: Record<string, unknown> = {
    name,
    status,
    priority,
    progress,
  };
  if (description) body.description = description;
  if (startDate) body.startDate = startDate;
  if (dueDate) body.dueDate = dueDate;
  if (ownerId) body.ownerId = ownerId;
  if (memberIds.length) body.members = memberIds;

  const summary = `Create project "${name}" with status "${status}", priority "${priority}", and initial progress ${progress}%.${
    duplicate ? ` [Notice: A project named "${name}" already exists in your workspace.]` : ""
  }`;

  const preview: Record<string, unknown> = {
    "Project Name": name,
    "Status": status,
    "Priority": priority,
    "Progress": `${progress}%`,
    "Owner": ownerDisplay,
    "Members": memberDisplays.length ? memberDisplays.join(", ") : "None assigned",
    "Start Date": startDate || "Not set",
    "Due Date": dueDate || "Not set",
    "Description": description || "None",
  };
  if (duplicate) {
    preview["Existing Project Notice"] = `A project with the name "${name}" already exists (ID: ${duplicate._id}). Creating another will share the same name.`;
  }

  return {
    name,
    description,
    status,
    priority,
    progress,
    startDate,
    dueDate,
    ownerId,
    memberIds,
    body,
    summary,
    preview,
  };
}

/**
 * Project sub-role rules (User.userRole), run at planning (tool precheck) and again at execution. Without a plan: may
 * the user create projects. With an update plan: may the user make these changes to this project.
 */
export async function assertProjectWriteAllowed(tenantId: string, userId: string, plan?: { projectOwnerId: string; projectMemberIds: string[]; projectName: string; body: Record<string, unknown> }) {
  const caller = await User.findOne({ _id: userId, tenantId }).select("role userRole").lean();
  const role = (caller as any)?.userRole || (caller as any)?.role;
  if (!plan) {
    if (role === "project-member") {
      throw new CommandActionError("Unauthorized: Project members cannot create new projects. An administrator or project manager role is required.");
    }
    if (!["project", "projects", "project-manager", "admin", "master-admin"].includes(role)) {
      throw new CommandActionError("Unauthorized: your role cannot create projects.");
    }
    return;
  }
  if (role === "project-member") {
    const isOwner = plan.projectOwnerId === String(userId);
    const isMember = plan.projectMemberIds.includes(String(userId));
    if (!isOwner && !isMember) {
      throw new CommandActionError(`Unauthorized: As a project member, you can only update projects you are assigned to as an owner or member. You are not assigned to "${plan.projectName}".`);
    }
    if (!isOwner) {
      if (plan.body.ownerId !== undefined) {
        throw new CommandActionError("Unauthorized: Project members cannot transfer project ownership. A project manager, administrator, or project owner is required.");
      }
      if (plan.body.members !== undefined) {
        throw new CommandActionError("Unauthorized: Project members cannot modify project team membership. A project manager, administrator, or project owner is required.");
      }
      if (plan.body.name !== undefined) {
        throw new CommandActionError("Unauthorized: Project members cannot rename projects. A project manager, administrator, or project owner is required.");
      }
      if (plan.body.status === "cancelled") {
        throw new CommandActionError("Unauthorized: Project members cannot cancel projects. An administrator, project manager, or project owner must cancel the project.");
      }
    }
  } else if (!["project", "projects", "project-manager", "admin", "master-admin"].includes(role)) {
    throw new CommandActionError("Unauthorized: your role cannot update projects.");
  }
}

export async function projectUpdatePlan(params: any, tenantId: string) {
  const project = await resolveProjectTarget(params, tenantId);
  const projectId = String(project._id);
  const projectName = project.name;
  const projectOwnerId = project.ownerId ? String(project.ownerId) : "";
  const projectMemberIds = Array.isArray(project.members) ? project.members.map((m: any) => String(m)) : [];

  const body: Record<string, unknown> = {};
  const diffs: { field: string; from: string; to: string }[] = [];

  // Name update
  if (params?.name || params?.newName) {
    const newName = String(params.name || params.newName).trim();
    if (!newName || newName.length < 2) throw new CommandActionError("Project name must be at least 2 characters.");
    if (newName.length > 120) throw new CommandActionError("Project name cannot exceed 120 characters.");
    if (newName !== project.name) {
      body.name = newName;
      diffs.push({ field: "Name", from: project.name, to: newName });
    }
  }

  // Description update
  if (params?.description !== undefined) {
    const newDesc = String(params.description).trim().slice(0, 2000);
    const oldDesc = project.description || "";
    if (newDesc !== oldDesc) {
      body.description = newDesc;
      diffs.push({ field: "Description", from: oldDesc ? (oldDesc.length > 40 ? oldDesc.slice(0, 37) + "..." : oldDesc) : "None", to: newDesc ? (newDesc.length > 40 ? newDesc.slice(0, 37) + "..." : newDesc) : "None" });
    }
  }

  // Status update
  if (params?.status) {
    const validStatuses = ["planning", "active", "on_hold", "completed", "cancelled"] as const;
    const rawStatus = String(params.status).toLowerCase().trim();
    if (!validStatuses.includes(rawStatus as any)) {
      throw new CommandActionError(`Invalid project status "${params.status}". Allowed values: ${validStatuses.join(", ")}.`);
    }
    if (rawStatus !== project.status) {
      body.status = rawStatus;
      diffs.push({ field: "Status", from: project.status, to: rawStatus });
      // If marking completed and progress was not explicitly supplied, set progress to 100
      if (rawStatus === "completed" && params?.progress === undefined && (project.progress ?? 0) < 100) {
        body.progress = 100;
        diffs.push({ field: "Progress", from: `${project.progress ?? 0}%`, to: "100%" });
      }
    }
  }

  // Priority update
  if (params?.priority) {
    const validPriorities = ["Low", "Medium", "High"] as const;
    const rawPriority = String(params.priority).trim();
    const matched = validPriorities.find((p) => p.toLowerCase() === rawPriority.toLowerCase());
    if (!matched) {
      throw new CommandActionError(`Invalid priority "${params.priority}". Allowed values: Low, Medium, High.`);
    }
    if (matched !== project.priority) {
      body.priority = matched;
      diffs.push({ field: "Priority", from: project.priority || "Medium", to: matched });
    }
  }

  // Progress update
  if (params?.progress !== undefined && params?.progress !== null && params?.progress !== "") {
    const num = Number(params.progress);
    if (Number.isNaN(num) || num < 0 || num > 100) {
      throw new CommandActionError("Project progress must be a number between 0 and 100.");
    }
    const rounded = Math.round(num);
    if (rounded !== project.progress) {
      body.progress = rounded;
      diffs.push({ field: "Progress", from: `${project.progress ?? 0}%`, to: `${rounded}%` });
    }
  }

  // Dates update
  let updatedStartDate = project.startDate ? new Date(project.startDate).toISOString().slice(0, 10) : undefined;
  let updatedDueDate = project.dueDate ? new Date(project.dueDate).toISOString().slice(0, 10) : undefined;

  if (params?.startDate !== undefined) {
    if (params.startDate === null || params.startDate === "") {
      if (project.startDate) {
        body.startDate = null;
        diffs.push({ field: "Start Date", from: updatedStartDate || "None", to: "Cleared" });
        updatedStartDate = undefined;
      }
    } else {
      const d = new Date(String(params.startDate).trim());
      if (Number.isNaN(d.getTime())) throw new CommandActionError(`Invalid start date: "${params.startDate}". Expected format: YYYY-MM-DD.`);
      const dStr = d.toISOString().slice(0, 10);
      if (dStr !== updatedStartDate) {
        body.startDate = dStr;
        diffs.push({ field: "Start Date", from: updatedStartDate || "None", to: dStr });
        updatedStartDate = dStr;
      }
    }
  }

  if (params?.dueDate !== undefined) {
    if (params.dueDate === null || params.dueDate === "") {
      if (project.dueDate) {
        body.dueDate = null;
        diffs.push({ field: "Due Date", from: updatedDueDate || "None", to: "Cleared" });
        updatedDueDate = undefined;
      }
    } else {
      const d = new Date(String(params.dueDate).trim());
      if (Number.isNaN(d.getTime())) throw new CommandActionError(`Invalid due date: "${params.dueDate}". Expected format: YYYY-MM-DD.`);
      const dStr = d.toISOString().slice(0, 10);
      if (dStr !== updatedDueDate) {
        body.dueDate = dStr;
        diffs.push({ field: "Due Date", from: updatedDueDate || "None", to: dStr });
        updatedDueDate = dStr;
      }
    }
  }

  if (updatedStartDate && updatedDueDate && new Date(updatedDueDate).getTime() < new Date(updatedStartDate).getTime()) {
    throw new CommandActionError(`Due date (${updatedDueDate}) cannot be earlier than start date (${updatedStartDate}).`);
  }

  // Owner update
  if (params?.owner || params?.ownerId) {
    const newOwner = await resolveProjectUser(params.owner || params.ownerId, tenantId);
    const newOwnerId = String(newOwner._id);
    if (newOwnerId !== projectOwnerId) {
      body.ownerId = newOwnerId;
      diffs.push({ field: "Owner", from: projectOwnerId ? "Previous owner" : "None", to: `${newOwner.name || newOwner.email} (${newOwner.email})` });
    }
  }

  // Members update
  if (params?.members !== undefined) {
    const rawMembers = Array.isArray(params.members)
      ? params.members
      : String(params.members).split(",").map((s: string) => s.trim()).filter(Boolean);
    const newMemberIds: string[] = [];
    const newMemberDisplays: string[] = [];
    for (const m of rawMembers) {
      const u = await resolveProjectUser(m, tenantId);
      const uid = String(u._id);
      if (!newMemberIds.includes(uid)) {
        newMemberIds.push(uid);
        newMemberDisplays.push(`${u.name || u.email}`);
      }
    }
    body.members = newMemberIds;
    diffs.push({ field: "Members", from: `${projectMemberIds.length} member(s)`, to: newMemberDisplays.length ? newMemberDisplays.join(", ") : "None" });
  }

  if (diffs.length === 0) {
    throw new CommandActionError(`No changes were specified for project "${projectName}".`);
  }

  const summary = `Update project "${projectName}": ${diffs.map((d) => `${d.field}: ${d.from} → ${d.to}`).join("; ")}.`;

  const preview: Record<string, unknown> = {
    "Project": projectName,
    "Project ID": projectId,
    "Changes": diffs.map((d) => `${d.field}: ${d.from} → ${d.to}`),
    snapshot: fieldSnapshot(project, pinnedKeys(body)),
  };

  return {
    doc: project,
    projectId,
    projectName,
    projectOwnerId,
    projectMemberIds,
    body,
    diffs,
    summary,
    preview,
  };
}

export async function productionOrderCreatePlan(params: any, tenantId: string, callerUserId?: string) {
  // 1. Validate quantity
  const rawQty = params?.quantity;
  if (rawQty === undefined || rawQty === null || rawQty === "") {
    throw new CommandActionError("Quantity to produce is required.");
  }
  const quantity = Number(rawQty);
  if (Number.isNaN(quantity) || !Number.isFinite(quantity) || quantity <= 0) {
    throw new CommandActionError("Quantity to produce must be a positive number greater than zero.");
  }

  // 2. Resolve Finished Product
  const productQuery = String(params?.productId || params?.product || "").trim();
  if (!productQuery) {
    throw new CommandActionError("A product to produce is required. Please specify a product name, code or ID.");
  }

  let productDoc: any;
  if (mongoose.isValidObjectId(productQuery)) {
    productDoc = await Product.findOne({ _id: productQuery, tenantId }).lean();
  }
  if (!productDoc) {
    const rxExact = new RegExp(`^${escapeRegex(productQuery)}$`, "i");
    productDoc = await Product.findOne({
      tenantId,
      $or: [{ "header.name": rxExact }, { "tab_general_information.default_code": rxExact }],
    }).lean();
  }
  if (!productDoc) {
    const rxPartial = new RegExp(escapeRegex(productQuery), "i");
    const matches = await Product.find({
      tenantId,
      $or: [{ "header.name": rxPartial }, { "tab_general_information.default_code": rxPartial }],
    }).limit(5).lean();
    if (matches.length === 1) productDoc = matches[0];
    else if (matches.length > 1) {
      const list = matches.map((p: any) => `"${p.header?.name || p.name}" (${p.tab_general_information?.default_code || p._id})`).join(", ");
      throw new CommandActionError(`Multiple products match "${productQuery}": ${list}. Please specify the product ID or exact name.`);
    }
  }
  if (!productDoc) {
    throw new CommandActionError(`No product matching "${productQuery}" was found in your workspace.`);
  }

  const productName = productDoc.header?.name || productDoc.name || "Product";
  const productCode = productDoc.tab_general_information?.default_code || "";
  const productUnit = productDoc.tab_general_information?.unit || "Units";

  // 3. Resolve Bill of Materials (BOM) & Check Product Consistency
  const bomQuery = String(params?.bomId || params?.bom || "").trim();
  let bomDoc: any;
  if (bomQuery) {
    if (mongoose.isValidObjectId(bomQuery)) {
      bomDoc = await BillOfMaterial.findOne({ _id: bomQuery, tenantId }).lean();
    }
    if (!bomDoc) {
      const rxExact = new RegExp(`^${escapeRegex(bomQuery)}$`, "i");
      bomDoc = await BillOfMaterial.findOne({ tenantId, "header.reference": rxExact }).lean();
    }
    if (!bomDoc) {
      const rxPartial = new RegExp(escapeRegex(bomQuery), "i");
      const matches = await BillOfMaterial.find({ tenantId, "header.reference": rxPartial }).limit(5).lean();
      if (matches.length === 1) bomDoc = matches[0];
      else if (matches.length > 1) {
        const list = matches.map((b: any) => `"${b.header?.reference || b._id}"`).join(", ");
        throw new CommandActionError(`Multiple BOMs match "${bomQuery}": ${list}. Please specify the BOM ID or exact reference.`);
      }
    }
    if (!bomDoc) {
      throw new CommandActionError(`No Bill of Materials (BOM) matching "${bomQuery}" was found in your workspace.`);
    }

    // Consistency check: BOM must match the product to produce
    if (String(bomDoc.header?.productId) !== String(productDoc._id)) {
      const bomProd = await Product.findOne({ _id: bomDoc.header?.productId, tenantId }).select("header.name").lean<any>();
      const bomProdName = bomProd?.header?.name || String(bomDoc.header?.productId);
      throw new CommandActionError(`BOM "${bomDoc.header?.reference || bomDoc._id}" is for product "${bomProdName}", not for "${productName}".`);
    }
  } else {
    // If not explicitly provided, find active BOM for this product in caller's workspace
    bomDoc = await BillOfMaterial.findOne({
      tenantId,
      "header.productId": productDoc._id,
      active: true,
    }).lean();
  }

  // 4. Calculate Authoritative Component Requirements from BOM
  const components_tab: Array<{ productId: mongoose.Types.ObjectId; toConsume: number; consumed: number }> = [];
  const componentDisplays: Array<{ name: string; code: string; toConsume: number; unit: string }> = [];

  if (bomDoc && Array.isArray(bomDoc.components_tab)) {
    const baseBomQty = Number(bomDoc.header?.quantity) > 0 ? Number(bomDoc.header.quantity) : 1;
    const ratio = quantity / baseBomQty;

    for (const comp of bomDoc.components_tab) {
      const compQty = Number(comp.quantity || 0);
      const needed = Math.round(compQty * ratio * 1000) / 1000;
      components_tab.push({
        productId: new mongoose.Types.ObjectId(String(comp.productId)),
        toConsume: needed,
        consumed: 0,
      });

      const cProd = await Product.findOne({ _id: comp.productId, tenantId })
        .select("header.name tab_general_information.default_code tab_general_information.unit")
        .lean<any>();
      componentDisplays.push({
        name: cProd?.header?.name || "Unknown Component",
        code: cProd?.tab_general_information?.default_code || "",
        toConsume: needed,
        unit: cProd?.tab_general_information?.unit || "Units",
      });
    }
  }

  // 5. Validate Scheduled Date
  let scheduledDate: Date | undefined;
  let scheduledDateStr: string | undefined;
  if (params?.scheduledDate) {
    const d = new Date(String(params.scheduledDate).trim());
    if (Number.isNaN(d.getTime())) {
      throw new CommandActionError(`Invalid scheduled date: "${params.scheduledDate}". Expected format: YYYY-MM-DD.`);
    }
    scheduledDate = d;
    scheduledDateStr = d.toISOString().slice(0, 10);
  }

  // 6. Resolve Responsible User
  let responsibleId: string | undefined;
  let responsibleDisplay = "Unassigned";
  const respQuery = String(params?.responsibleId || params?.responsible || "").trim();
  if (respQuery) {
    let respUser: any;
    if (mongoose.isValidObjectId(respQuery)) {
      respUser = await User.findOne({ _id: respQuery, tenantId }).select("name email").lean();
    }
    if (!respUser) {
      const rxExact = new RegExp(`^${escapeRegex(respQuery)}$`, "i");
      respUser = await User.findOne({ tenantId, $or: [{ name: rxExact }, { email: rxExact }] }).select("name email").lean();
    }
    if (!respUser) {
      const rxPartial = new RegExp(escapeRegex(respQuery), "i");
      const matches = await User.find({ tenantId, $or: [{ name: rxPartial }, { email: rxPartial }] }).select("name email").limit(5).lean();
      if (matches.length === 1) respUser = matches[0];
      else if (matches.length > 1) {
        const names = matches.map((u: any) => `"${u.name || u.email}"`).join(", ");
        throw new CommandActionError(`Multiple users match "${respQuery}": ${names}. Please specify the user ID or exact email.`);
      }
    }
    if (!respUser) {
      throw new CommandActionError(`No user matching "${respQuery}" was found in your workspace.`);
    }
    responsibleId = String(respUser._id);
    responsibleDisplay = `${respUser.name || respUser.email} (${respUser.email || ""})`.trim();
  } else if (callerUserId && mongoose.isValidObjectId(callerUserId)) {
    responsibleId = callerUserId;
    const caller = await User.findOne({ _id: callerUserId, tenantId }).select("name email").lean<any>();
    if (caller) responsibleDisplay = `${caller.name || caller.email} (${caller.email || ""})`.trim();
  }

  // 7. Assemble Order Body
  const body: Record<string, unknown> = {
    header: {
      productId: String(productDoc._id),
      quantity,
      ...(bomDoc ? { bomId: String(bomDoc._id) } : {}),
      ...(scheduledDate ? { scheduledDate } : {}),
      ...(responsibleId ? { responsibleId } : {}),
    },
    components_tab,
    miscellaneous: {
      source: params?.idempotencyKey
        ? `AI-PLAN-${params.idempotencyKey}`
        : params?.source
        ? String(params.source).trim()
        : "AI Draft",
      ...(params?.projectId ? { projectId: String(params.projectId).trim() } : {}),
      ...(params?.notes ? { notes: String(params.notes).trim() } : {}),
    },
    demandSource: {
      type: "forecast",
      referenceId: params?.idempotencyKey ? String(params.idempotencyKey).trim() : undefined,
    },
    productionStatus: "demand_forecast",
    status: "draft",
  };

  const bomRef = bomDoc ? (bomDoc.header?.reference || String(bomDoc._id)) : "None (No BOM linked)";
  const summary = `Create draft production order for ${quantity} ${productUnit} of "${productName}" in Demand / Forecast stage.${
    bomDoc ? ` Linked BOM: "${bomRef}" (${components_tab.length} component line(s)).` : " No BOM linked."
  }`;

  const preview: Record<string, unknown> = {
    "Product to Produce": `${productName}${productCode ? ` (${productCode})` : ""}`,
    "Product ID": String(productDoc._id),
    "Quantity to Produce": `${quantity} ${productUnit}`,
    "Stage": "Demand / Forecast (Draft / Planning)",
    "Bill of Materials (BOM)": bomRef,
    "BOM ID": bomDoc ? String(bomDoc._id) : "None",
    "Scheduled Date": scheduledDateStr || "Not scheduled",
    "Responsible Person": responsibleDisplay,
    "Component Requirements": componentDisplays.length
      ? componentDisplays.map((c) => `${c.name}: ${c.toConsume} ${c.unit}`).join("; ")
      : "None",
    "Stock Posting": "None (Draft / Planning only — no stock reserved or issued)",
    "Notes": params?.notes ? String(params.notes).trim() : "None",
  };

  return {
    productId: String(productDoc._id),
    productName,
    quantity,
    bomId: bomDoc ? String(bomDoc._id) : undefined,
    bomReference: bomRef,
    scheduledDate: scheduledDateStr,
    responsibleId,
    componentsCount: components_tab.length,
    body,
    summary,
    preview,
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Owner decision (Nov 2026): never offered, proposed or executed through any AI path (Command Center, chat or Brain). */
export const AI_REFUSED_ACTIONS: ReadonlySet<string> = new Set(["update_user_role", "create_stock_adjustment", "delete_lead"]);

export const COMMAND_ACTION_TYPES = Object.keys(COMMAND_ACTIONS).filter((k) => isCommandAction(k));

/** Generated from the registry, so the assistant is only ever told about actions the chat can really perform. */
export function chatActionManifest(): string {
  return Object.values(COMMAND_ACTIONS).filter((a) => a.chat).map((a) => `- ${a.chat!.does}. Request: "${a.chat!.example}"`).join("\n");
}

/**
 * Resolve name-based references to ids for actions that target an existing record (e.g. a lead by name).
 * Throws CommandActionError on missing/ambiguous so callers report it the same way. Create-type actions
 * resolve their own targets inside buildPreview/execute, so this is a no-op for them.
 * (Moved from app/api/ai/command/route.ts; the name is now regex-escaped so it matches literally.)
 */
async function removableLead(params: any, tenantId: string) {
  if (!params?.leadId) throw new CommandActionError("Which lead should be deleted?");
  const lead = await CrmLead.findOne({ _id: params.leadId, tenantId });
  if (!lead) throw new CommandActionError("Lead not found.");
  if (lead.status === "Converted") throw new CommandActionError(`Lead "${lead.lead_name}" has been converted, so it can't be deleted.`);
  if (lead.status === "Disqualified" && lead.disqualification_reason === "Deleted") throw new CommandActionError(`Lead "${lead.lead_name}" is already deleted.`);
  return lead;
}

/** Read-back for a lead delete: the same state the CRM screen's delete leaves. */
export async function leadRemoved(leadId: string, tenantId: string) {
  const lead = await CrmLead.findOne({ _id: leadId, tenantId }).select("status disqualification_reason").lean<{ status?: string; disqualification_reason?: string }>();
  return lead?.status === "Disqualified" && lead.disqualification_reason === "Deleted";
}

/** The lead fields the AI may change. Status has its own action; owner, score, tenant and conversion links are never editable here. */
const LEAD_TEXT_FIELDS: Record<string, number> = { company_name: 200, location: 200, industry: 100, budget_range: 100, expected_timeline: 100, notes: 2000 };

function leadUpdateBody(params: any) {
  const body: Record<string, unknown> = {};
  const given = (v: unknown) => typeof v === "string" && v.trim() !== "";
  if (given(params?.newName)) body.lead_name = String(params.newName).trim().slice(0, 200);
  for (const [field, max] of Object.entries(LEAD_TEXT_FIELDS)) {
    if (given(params?.[field])) body[field] = String(params[field]).trim().slice(0, max);
  }
  if (given(params?.email)) {
    if (!isValidEmail(params.email)) throw new CommandActionError(`"${params.email}" is not a valid email address.`);
    body.email = String(params.email).trim();
  }
  if (given(params?.phone)) {
    if (!isValidPhone(params.phone)) throw new CommandActionError(`"${params.phone}" is not a valid phone number.`);
    body.phone = String(params.phone).trim();
  }
  for (const field of ["priority", "source"]) {
    if (!given(params?.[field])) continue;
    const allowed: string[] = (CrmLead.schema.path(field) as any).enumValues;
    const match = allowed.find((v) => v.toLowerCase() === String(params[field]).trim().toLowerCase());
    if (!match) throw new CommandActionError(`Lead ${field} must be one of: ${allowed.join(", ")}.`);
    body[field] = match;
  }
  if (given(params?.next_followup_date)) {
    if (!isValidDateOnly(String(params.next_followup_date))) throw new CommandActionError("The next follow-up date must be a real date in YYYY-MM-DD format.");
    body.next_followup_date = String(params.next_followup_date);
  }
  return body;
}

const sameValue = (current: unknown, next: unknown) => (current instanceof Date ? current.toISOString().slice(0, 10) === next : String(current ?? "") === String(next));

async function leadUpdatePlan(params: any, tenantId: string) {
  if (!params?.leadId) throw new CommandActionError("Which lead should be updated?");
  const doc = await CrmLead.findOne({ _id: params.leadId, tenantId });
  if (!doc) throw new CommandActionError("Lead not found.");
  const requested = leadUpdateBody(params);
  const body = Object.fromEntries(Object.entries(requested).filter(([k, v]) => !sameValue(doc.get(k), v)));
  if (!Object.keys(body).length) throw new CommandActionError(Object.keys(requested).length ? `Lead "${doc.lead_name}" already has those details.` : "Which lead details should change?");
  const diffs = Object.entries(body).map(([field, to]) => ({ field, from: doc.get(field), to }));
  const summary = `Update lead "${doc.lead_name}": ${diffs.map((d) => `${d.field.replace(/_/g, " ")} ${d.from ? `from "${d.from instanceof Date ? businessDate(d.from) : d.from}" ` : ""}to "${d.to}"`).join(", ")}.`;
  return { doc, leadId: String(doc._id), leadName: doc.lead_name, body, diffs, summary, snapshot: fieldSnapshot(doc, Object.keys(body)) };
}

/** Read-back: every requested field holds the requested value. Used by the Brain's verify step. */
export async function leadUpdateApplied(leadId: string, params: any, tenantId: string) {
  const doc = await CrmLead.findOne({ _id: leadId, tenantId });
  return Boolean(doc) && Object.entries(leadUpdateBody(params)).every(([k, v]) => sameValue(doc!.get(k), v));
}

export async function resolveActionParams(actionType: string, actionParams: any, tenantId: string) {
  const params = { ...actionParams };
  if ((actionType === "update_lead_status" || actionType === "update_lead" || actionType === "remove_lead" || actionType === "delete_lead") && !params.leadId && params.leadName) {
    const matches = await CrmLead.find({ tenantId, lead_name: new RegExp(escapeRegex(String(params.leadName)), "i") }).select("lead_name").limit(2).lean();
    if (matches.length === 0) throw new CommandActionError(`No lead named "${params.leadName}" found.`);
    if (matches.length > 1) throw new CommandActionError(`Multiple leads match "${params.leadName}". Please be more specific.`);
    params.leadId = String((matches[0] as any)._id);
  }
  return params;
}

/** JSON-comparable current values of the fields a plan will change (dotted paths allowed). */
function fieldSnapshot(doc: any, keys: string[]) {
  return Object.fromEntries(keys.map((k) => {
    const v = k.split(".").reduce((o, part) => o?.[part], doc);
    return [k, v == null ? null : v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.map(String).sort() : typeof v === "object" ? String(v) : v];
  }));
}
/** Fields a Brain update pins at preview time; derived or guard fields are left out. */
const pinnedKeys = (body: Record<string, unknown>) => Object.keys(body).filter((k) => !["components_tab", "expectedProductionStatus", "productionStatus", "assignmentType"].includes(k));
/** Refuses (before any write) when someone edited a pinned field after the user saw the plan. */
function assertUnchanged(expected: unknown, doc: any, label: string) {
  if (!expected || typeof expected !== "object") return;
  const now = fieldSnapshot(doc, Object.keys(expected));
  const changed = Object.keys(expected).filter((k) => JSON.stringify((expected as any)[k]) !== JSON.stringify(now[k]));
  if (changed.length) throw new CommandActionError(`${label} was changed by someone else after this plan was shown (${changed.join(", ")}), so it was not applied. Ask again to see the current values.`);
}
/** Brain updates whose preview carries a snapshot of the values shown; the confirm refuses if they changed. */
const SNAPSHOT_UPDATES = ["update_project", "update_production_order", "update_admin_task", "update_lead", "remove_lead"];

/** Params to store on a proposal: for record updates, pin the previewed target and its shown values so execution
 * can never hit a different record (e.g. a later same-name match) or overwrite an edit made after the preview. */
export function bindProposalParams(actionType: string, params: Record<string, unknown>, preview: Record<string, unknown>) {
  if (actionType === "update_customer") {
    const p = preview as { customerId: string; changes: { field: string; from?: string }[] };
    return { ...params, customerId: p.customerId, expected: Object.fromEntries(p.changes.map((d) => [d.field, d.from ?? null])) };
  }
  if (actionType === "update_lead" || actionType === "remove_lead") return { ...params, leadName: preview.leadName, expected: preview.snapshot };
  // create_production_order's run-once key is not stored here: the executor passes it (proposal id + step) in ctx.
  if (SNAPSHOT_UPDATES.includes(actionType) && preview?.snapshot) return { ...params, expected: preview.snapshot };
  return params;
}

export function isCommandAction(actionType: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMMAND_ACTIONS, actionType) && !COMMAND_ACTIONS[actionType].brainOnly && !AI_REFUSED_ACTIONS.has(actionType);
}

export interface BatchStep {
  actionType: string;
  params: Record<string, unknown>;
}
export interface BatchStepResult {
  actionType: string;
  ok: boolean;
  resultRef?: string;
  error?: string;
}

/**
 * Execute a batch of confirmed actions in order. Steps run sequentially so a
 * later step can depend on an earlier one (e.g. create a customer, then an
 * invoice for that customer resolved by name). Stops at the first failure and
 * returns what completed — partial results are surfaced to the user rather than
 * silently swallowed. Each step's own execute() writes its own audit row.
 */
export async function executeCommandBatch(
  steps: BatchStep[],
  tenantId: string,
  userId: string,
): Promise<{ completed: number; total: number; results: BatchStepResult[]; failedIndex: number | null }> {
  const results: BatchStepResult[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!isCommandAction(step.actionType)) {
      results.push({ actionType: step.actionType, ok: false, error: "unknown action" });
      return { completed: i, total: steps.length, results, failedIndex: i };
    }
    try {
      const { resultRef } = await COMMAND_ACTIONS[step.actionType].execute(step.params, tenantId, userId);
      results.push({ actionType: step.actionType, ok: true, resultRef });
    } catch (err: any) {
      results.push({ actionType: step.actionType, ok: false, error: err?.message || "failed" });
      return { completed: i, total: steps.length, results, failedIndex: i };
    }
  }
  return { completed: steps.length, total: steps.length, results, failedIndex: null };
}

const ymd = (v: unknown, what: string) => {
  const s = String(v ?? "").trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00.000Z`) : new Date(NaN);
  if (Number.isNaN(d.getTime())) throw new CommandActionError(`Invalid ${what}: "${s}". Expected format: YYYY-MM-DD.`);
  return d;
};

/**
 * Edit a production order still in Demand / Forecast in THIS workspace. A new quantity recomputes the components from
 * the linked BOM (same formula as creation). Stage moves allowed: → production_order or → cancelled (no stock effect).
 * The body uses dotted paths only, because the PATCH route $sets the whole body.
 */
export async function productionOrderUpdatePlan(params: any, tenantId: string) {
  const ref = String(params?.orderId || params?.order || "").trim();
  if (!ref) throw new CommandActionError("Which production order should be changed? Give its number (e.g. WH/MO/00001).");
  let order: any = mongoose.isValidObjectId(ref) ? await ManufacturingOrder.findOne({ _id: ref, tenantId }).lean() : null;
  if (!order) order = await ManufacturingOrder.findOne({ tenantId, "header.name": new RegExp(`^${escapeRegex(ref)}$`, "i") }).lean();
  if (!order) throw new CommandActionError(`No production order "${ref}" was found in your workspace.`);
  const name = order.header?.name || String(order._id);
  if (order.productionStatus !== PRODUCTION_STATUS.DEMAND_FORECAST) {
    const label = PRODUCTION_STATUS_LABELS[order.productionStatus as ProductionStatus] || order.productionStatus || order.status || "a later stage";
    throw new CommandActionError(`Production order ${name} is at "${label}". The assistant can only change orders still in Demand / Forecast; reservation, material issue, QC and finishing are done on the Manufacturing screen.`);
  }

  const body: Record<string, unknown> = {};
  const diffs: string[] = [];
  if (params?.quantity !== undefined && params?.quantity !== null && params?.quantity !== "") {
    const qty = Number(params.quantity);
    if (!Number.isFinite(qty) || qty <= 0) throw new CommandActionError("Quantity to produce must be a positive number greater than zero.");
    if (qty !== Number(order.header?.quantity)) {
      body["header.quantity"] = qty;
      diffs.push(`Quantity: ${order.header?.quantity} → ${qty}`);
      if (order.header?.bomId) {
        const bom: any = await BillOfMaterial.findOne({ _id: order.header.bomId, tenantId }).lean();
        if (!bom) throw new CommandActionError(`The BOM linked to ${name} was not found in your workspace, so its component requirements can't be recalculated.`);
        const ratio = qty / (Number(bom.header?.quantity) > 0 ? Number(bom.header.quantity) : 1);
        body.components_tab = (bom.components_tab ?? []).map((c: any) => ({ productId: String(c.productId), toConsume: Math.round(Number(c.quantity || 0) * ratio * 1000) / 1000, consumed: 0 }));
        diffs.push(`components recalculated from BOM "${bom.header?.reference || bom._id}"`);
      }
    }
  }
  if (params?.scheduledDate) {
    const d = ymd(params.scheduledDate, "scheduled date");
    body["header.scheduledDate"] = d;
    diffs.push(`Scheduled date: ${order.header?.scheduledDate ? new Date(order.header.scheduledDate).toISOString().slice(0, 10) : "none"} → ${d.toISOString().slice(0, 10)}`);
  }
  if (params?.responsible || params?.responsibleId) {
    const u = await resolveProjectUser(params.responsibleId || params.responsible, tenantId);
    body["header.responsibleId"] = String(u._id);
    diffs.push(`Responsible: ${u.name || u.email}`);
  }
  if (params?.notes) {
    body["miscellaneous.notes"] = String(params.notes).trim().slice(0, 500);
    diffs.push("Notes updated");
  }
  if (params?.stage) {
    const next = String(params.stage).trim() as ProductionStatus;
    if (!([PRODUCTION_STATUS.PRODUCTION_ORDER, PRODUCTION_STATUS.CANCELLED] as string[]).includes(next) || !isValidProductionTransition(order.productionStatus, next)) {
      throw new CommandActionError(`The assistant can only move ${name} from Demand / Forecast to Production Order, or cancel it.`);
    }
    body.productionStatus = next;
    diffs.push(`Stage: Demand / Forecast → ${PRODUCTION_STATUS_LABELS[next]}`);
  }
  if (!diffs.length) throw new CommandActionError(`What should change on ${name}? (quantity, scheduled date, responsible person, notes, or stage).`);
  // Compare-and-set: the route applies the update only while the order is still in Demand / Forecast (409 otherwise),
  // so a person firming, reserving or cancelling it at the same moment always wins.
  body.expectedProductionStatus = PRODUCTION_STATUS.DEMAND_FORECAST;
  return {
    orderId: String(order._id),
    orderName: name,
    diffs,
    body,
    summary: `Update production order ${name}: ${diffs.join("; ")}. No stock is reserved, issued or moved; later stages stay on the Manufacturing screen.`,
    preview: { order: name, changes: diffs, stockEffect: "none", snapshot: fieldSnapshot(order, pinnedKeys(body)) },
    doc: order,
  };
}

const ADMIN_TASK_PRIORITIES = ["low", "medium", "high", "urgent"];

/** Allowlisted admin task fields resolved in THIS workspace; never tenantId, aiGenerated or project links from input. */
async function adminTaskFields(params: any, tenantId: string) {
  const body: Record<string, unknown> = {};
  const details: string[] = [];
  if (params?.description !== undefined) body.description = String(params.description).trim().slice(0, 2000);
  if (params?.priority) {
    const p = String(params.priority).trim().toLowerCase();
    if (!ADMIN_TASK_PRIORITIES.includes(p)) throw new CommandActionError(`Priority must be one of: ${ADMIN_TASK_PRIORITIES.join(", ")}.`);
    body.priority = p;
    details.push(`priority ${p}`);
  }
  if (params?.status) {
    const s = String(params.status).trim().toLowerCase().replace(/\s+/g, "_");
    if (!(TASK_STATUS_VALUES as readonly string[]).includes(s)) throw new CommandActionError(`Status must be one of: ${TASK_STATUS_VALUES.join(", ")}.`);
    body.status = s;
    details.push(`status ${s}`);
  }
  if (params?.dueDate) {
    const d = ymd(params.dueDate, "due date");
    body.dueDate = d;
    details.push(`due ${d.toISOString().slice(0, 10)}`);
  }
  if (params?.assignee || params?.assigneeId) {
    const u = await resolveProjectUser(params.assigneeId || params.assignee, tenantId);
    body.assignee = String(u._id);
    body.assignmentType = "user";
    details.push(`assigned to ${u.name || u.email}`);
  }
  return { body, details };
}

async function adminTaskPlan(params: any, tenantId: string) {
  const title = String(params?.title ?? "").trim();
  if (!title) throw new CommandActionError("What is the task's title?");
  if (title.length > 200) throw new CommandActionError("The task title must be 200 characters or fewer.");
  const { body, details } = await adminTaskFields(params, tenantId);
  return { body: { title, ...body }, details, preview: { title, ...body } };
}

async function adminTaskUpdatePlan(params: any, tenantId: string) {
  const ref = String(params?.taskId || params?.task || "").trim();
  if (!ref) throw new CommandActionError("Which task should be updated?");
  let task: any = mongoose.isValidObjectId(ref) ? await AdminTask.findOne({ _id: ref, tenantId }).lean() : null;
  if (!task) {
    const matches: any[] = await AdminTask.find({ tenantId, title: new RegExp(`^${escapeRegex(ref)}$`, "i") }).limit(2).lean();
    if (matches.length > 1) throw new CommandActionError(`More than one task is titled "${ref}". Which one?`);
    task = matches[0];
  }
  if (!task) throw new CommandActionError(`No task "${ref}" was found in your workspace.`);
  const { body } = await adminTaskFields(params, tenantId);
  if (params?.title) {
    const t = String(params.title).trim();
    if (!t || t.length > 200) throw new CommandActionError("The task title must be 1–200 characters.");
    body.title = t;
  }
  const show = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null || v === "" ? "none" : String(v));
  const current = (k: string) => (k === "assignee" ? (task.assignee ? String(task.assignee) : undefined) : task[k]);
  const diffs = Object.keys(body)
    .filter((k) => k !== "assignmentType" && show(body[k]) !== show(current(k)))
    .map((k) => `${k}: ${show(current(k))} → ${show(body[k])}`);
  if (!diffs.length) throw new CommandActionError(`Nothing would change on "${task.title}". What should be updated?`);
  return { doc: task, taskId: String(task._id), taskTitle: task.title as string, body, diffs, preview: { task: task.title, changes: diffs, snapshot: fieldSnapshot(task, pinnedKeys(body)) } };
}

/** Resolve target Project for task assignment within authenticated tenant. */
export async function resolveProjectForTask(params: any, tenantId: string) {
  const query = String(params?.projectId || params?.project || params?.projectName || "").trim();
  if (!query) throw new CommandActionError("Which project is this task for? Please provide a project name or ID.");

  if (mongoose.isValidObjectId(query)) {
    const proj = await Project.findOne({ _id: query, tenantId }).lean<any>();
    if (proj) return proj;
    if (params?.projectId) throw new CommandActionError("No project matching that ID was found in your workspace.");
  }

  const exactMatches = await Project.find({ tenantId, name: new RegExp(`^${escapeRegex(query)}$`, "i") }).lean<any[]>();
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    throw new CommandActionError(`Multiple projects named "${query}" found. Please specify by project ID.`);
  }

  const partialMatches = await Project.find({ tenantId, name: new RegExp(escapeRegex(query), "i") }).limit(5).lean<any[]>();
  if (partialMatches.length === 0) {
    throw new CommandActionError(`No project matching "${query}" was found in your workspace.`);
  }
  if (partialMatches.length === 1) return partialMatches[0];

  const names = partialMatches.map((p) => `"${p.name}" (ID: ${p._id})`).join(", ");
  throw new CommandActionError(`Multiple projects match "${query}": ${names}. Please specify the project ID or exact name.`);
}

export async function projectTaskPlan(params: any, tenantId: string) {
  const title = String(params?.title ?? "").trim();
  if (!title) throw new CommandActionError("What is the task's title?");
  if (title.length > 200) throw new CommandActionError("The task title must be 200 characters or fewer.");

  const projectDoc = await resolveProjectForTask(params, tenantId);
  const projectId = String(projectDoc._id);
  const projectName = String(projectDoc.name || "Untitled Project");

  const { body: taskBody, details } = await adminTaskFields(params, tenantId);

  const body: Record<string, unknown> = {
    title,
    ...taskBody,
    project: projectId,
    assignmentType: taskBody.assignmentType || "user",
  };

  const allDetails = [`project: "${projectName}"`, ...details];
  const summary = `Create project task "${title}" for project "${projectName}"${details.length ? ` (${details.join(", ")})` : ""}.`;
  const preview: Record<string, unknown> = {
    "Task Title": title,
    "Project": projectName,
    "Project ID": projectId,
    ...taskBody,
  };

  return {
    title,
    body,
    project: projectDoc,
    projectId,
    projectName,
    details: allDetails,
    summary,
    preview,
  };
}
