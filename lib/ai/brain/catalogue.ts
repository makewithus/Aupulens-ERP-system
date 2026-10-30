import { COMMAND_ACTIONS, LEAD_STATUSES } from "@/lib/ai/commandActions";
import type { AiToolSpec } from "@/lib/ai/claude";
import { executeErpQuery, customerName } from "@/lib/ai/erpQuery";
import { runCombinedSearch } from "@/lib/search/universalSearch";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import Customer from "@/models/sales/Customer";
import CrmLead from "@/models/crm/Lead";
import CrmTask from "@/models/crm/Task";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { getCustomerViaRoute, type BrainScope } from "./routeAdapter";

/**
 * The AI brain's capability catalogue: the ONLY tools the model is offered. Writes delegate to the existing
 * COMMAND_ACTIONS (their validation, tenant scoping and audit logging); reads delegate to existing query/search
 * code or a reviewed route. Anything not listed here (deletes, role changes, journals, payments, inventory, HR…)
 * does not exist as far as the model is concerned. Add a capability by adding one entry after review.
 */
export type { BrainScope };

/** Both switches must be on: the environment kill switch and the tenant's existing plan feature flag. */
export async function isBrainEnabled(tenantId: string): Promise<boolean> {
  if (process.env.AI_BRAIN_ENABLED !== "true") return false;
  try {
    return (await resolveEntitlements(tenantId)).featureFlags?.ai_brain === true;
  } catch {
    return false; // fail closed
  }
}

const text = (description: string) => ({ type: "string", description });
const REF_NOTE = 'To use a record created by an earlier step of this plan, pass "{{step:N}}" (N = that step number).';

interface ReadTool { spec: AiToolSpec; run: (args: Record<string, unknown>, scope: BrainScope) => Promise<unknown> }
export interface WriteTool {
  spec: AiToolSpec;
  action: keyof typeof COMMAND_ACTIONS;
  /** Confirms the persisted outcome before a step is reported as done. */
  verify: (resultRef: string, args: Record<string, any>, tenantId: string) => Promise<boolean>;
}

const summariseRow = (r: any) => ({
  id: String(r._id),
  number: r.number || r.quoteNumber || r.header?.name,
  customer: r.customerName,
  name: r.header ? customerName(r) : undefined,
  amount: r.totalAmount ?? r.totals?.amountTotal ?? r.tab_general_information?.list_price,
  status: r.status || r.salesOrderStatus,
});

export const READ_TOOLS: Record<string, ReadTool> = {
  erp_query: {
    spec: {
      name: "erp_query",
      description: "Look up, count or total sales records in this workspace: invoices, quotes, sales orders, customers or products. Use it to find records (and their ids) before changing them.",
      parameters: {
        type: "object",
        properties: {
          entity: { type: "string", enum: ["invoice", "customer", "quote", "sales_order", "product"] },
          operation: { type: "string", enum: ["search", "count", "sum", "lookup"] },
          status: { type: "string", enum: ["issued", "unpaid", "overdue", "paid", "draft", "cancelled"] },
          customer: text("Filter invoices/quotes/orders by customer name"),
          name: text("Name to search for (customers/products)"),
          identifier: text("Document number, e.g. INV-0001"),
        },
        required: ["entity", "operation"],
        additionalProperties: false,
      },
    },
    async run(args, scope) {
      const r = await executeErpQuery(scope, args); // its zod schema rejects anything unexpected
      return { count: r.count, total: r.total, rows: r.rows.slice(0, 10).map(summariseRow) };
    },
  },
  search: {
    spec: {
      name: "search",
      description: "Keyword search across the records this user can see (customers, leads, invoices, and more).",
      parameters: { type: "object", properties: { term: text("What to search for") }, required: ["term"], additionalProperties: false },
    },
    async run(args, scope) {
      const { results } = await runCombinedSearch(scope.tenantId, scope.role, String(args.term ?? "").slice(0, 200));
      return results.slice(0, 10);
    },
  },
  get_customer: {
    spec: {
      name: "get_customer",
      description: "Get one customer's contact and tax details by id (find the id with erp_query or search first).",
      parameters: { type: "object", properties: { customerId: text("Customer id") }, required: ["customerId"], additionalProperties: false },
    },
    run: (args, scope) => getCustomerViaRoute(args.customerId, scope),
  },
};

const exists = (model: any) => async (id: string, _args: unknown, tenantId: string) => Boolean(await model.exists({ _id: id, tenantId }));

export const WRITE_TOOLS: Record<string, WriteTool> = {
  create_customer: {
    action: "create_customer",
    verify: exists(Customer),
    spec: {
      name: "create_customer",
      description: "Create a new customer.",
      parameters: {
        type: "object",
        properties: { name: text("Customer name"), is_company: { type: "boolean", description: "true for a business, false for an individual" }, email: text("Email"), phone: text("Phone"), gstin: text("GSTIN"), pan: text("PAN") },
        required: ["name"], additionalProperties: false,
      },
    },
  },
  update_customer: {
    action: "update_customer",
    verify: exists(Customer), // update_customer itself compare-and-sets and reads back the changed fields
    spec: {
      name: "update_customer",
      description: "Change an existing customer's email, phone, mobile, GSTIN or PAN.",
      parameters: {
        type: "object",
        properties: {
          customerName: text("Existing customer's name"),
          customerId: text(`Customer id, if known. ${REF_NOTE}`),
          changes: { type: "object", properties: { email: text("New email"), phone: text("New phone"), mobile: text("New mobile"), gstin: text("New GSTIN"), pan: text("New PAN") }, additionalProperties: false },
        },
        required: ["changes"], additionalProperties: false,
      },
    },
  },
  create_lead: {
    action: "create_lead",
    verify: exists(CrmLead),
    spec: {
      name: "create_lead",
      description: "Create a new CRM lead.",
      parameters: {
        type: "object",
        properties: { lead_name: text("Person or company name"), company_name: text("Company"), email: text("Email"), phone: text("Phone"), source: text("Lead source, e.g. Referral"), notes: text("Notes") },
        required: ["lead_name"], additionalProperties: false,
      },
    },
  },
  update_lead_status: {
    action: "update_lead_status",
    verify: async (id, args, tenantId) => (await CrmLead.findOne({ _id: id, tenantId }).select("status").lean<{ status?: string }>())?.status === args.status,
    spec: {
      name: "update_lead_status",
      description: "Change a CRM lead's status.",
      parameters: {
        type: "object",
        properties: { leadName: text("Lead name"), leadId: text(`Lead id, if known. ${REF_NOTE}`), status: { type: "string", enum: LEAD_STATUSES } },
        required: ["status"], additionalProperties: false,
      },
    },
  },
  create_task: {
    action: "create_task",
    verify: exists(CrmTask),
    spec: {
      name: "create_task",
      description: "Create a follow-up task assigned to the current user.",
      parameters: {
        type: "object",
        properties: { title: text("What to do"), dueInDays: { type: "number", description: "Days from today until due" }, priority: { type: "string", enum: ["Low", "Medium", "High"] }, leadId: text(`Related lead id, optional. ${REF_NOTE}`) },
        required: ["title"], additionalProperties: false,
      },
    },
  },
  create_invoice: {
    action: "create_invoice",
    verify: async (id, _args, tenantId) => (await SalesInvoice.findOne({ _id: id, tenantId }).select("status").lean<{ status?: string }>())?.status === "draft",
    spec: {
      name: "create_invoice",
      description: "Create a DRAFT sales invoice (nothing is posted to the ledger; the user reviews and issues it).",
      parameters: {
        type: "object",
        properties: {
          customerName: text("Existing customer's exact name"),
          customerId: text(`Customer id, if known. ${REF_NOTE}`),
          lineItems: {
            type: "array",
            items: { type: "object", properties: { name: text("Item"), qty: { type: "number" }, unitPrice: { type: "number" }, taxRate: { type: "number", description: "GST %" } }, required: ["name", "qty", "unitPrice"], additionalProperties: false },
          },
          reference: text("Reference"), notes: text("Notes"),
        },
        required: ["lineItems"], additionalProperties: false,
      },
    },
  },
};

export const BRAIN_TOOL_SPECS: AiToolSpec[] = [...Object.values(READ_TOOLS), ...Object.values(WRITE_TOOLS)].map((t) => t.spec);

/**
 * Keep only the arguments a tool's schema declares (recursing into objects and arrays of objects). Protected
 * fields such as tenantId, owner or role can therefore never reach an action, whatever the model sends.
 */
export function allowlistArgs(value: unknown, schema: any): any {
  if (schema?.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if ((value as any)[key] !== undefined) out[key] = allowlistArgs((value as any)[key], sub);
    }
    return out;
  }
  if (schema?.type === "array" && Array.isArray(value)) return value.slice(0, 50).map((v) => allowlistArgs(v, schema.items));
  if (schema?.type === "string") return typeof value === "string" ? value.slice(0, 500) : String(value ?? "");
  if (schema?.type === "number") return Number(value);
  if (schema?.type === "boolean") return value === true || value === "true";
  return undefined;
}

