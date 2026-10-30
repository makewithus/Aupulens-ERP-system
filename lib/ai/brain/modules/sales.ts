import { executeErpQuery, customerName } from "@/lib/ai/erpQuery";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Subscription from "@/models/sales/Subscription";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import { lookupTool } from "../lookup";
import { getCustomerViaRoute } from "../routeAdapter";
import { text, REF_NOTE, exists, idOf, readResult, type BrainModule } from "../tools";

const summariseRow = (r: any) => ({
  id: String(r._id),
  number: r.number || r.quoteNumber || r.header?.name,
  customer: r.customerName,
  customerId: idOf(r.customerId),
  name: r.header ? customerName(r) : undefined,
  amount: r.totalAmount ?? r.totals?.amountTotal ?? r.tab_general_information?.list_price,
  status: r.status || r.salesOrderStatus,
});

export const sales: BrainModule = {
  module: "sales",
  read: {
    sales_lookup: lookupTool("sales_lookup", "List, count or total customer payments, subscriptions and delivery challans.", {
      payment: { model: Payment, search: ["paymentNumber", "reference"], statusField: "status", dateField: "paymentDate", amountField: "amountReceived", sort: { paymentDate: -1 },
        fields: { number: "paymentNumber", date: "paymentDate", amount: "amountReceived", mode: "mode", status: "status", reference: "reference" }, links: { customerId: "customerId" } },
      subscription: { model: Subscription, search: ["number", "profileName", "referenceNumber"], statusField: "status", dateField: "startDate", amountField: "totalAmount", sort: { startDate: -1 },
        fields: { number: "number", name: "profileName", amount: "totalAmount", status: "status", startDate: "startDate", nextBillingOn: "nextBillingOn" }, links: { customerId: "customerId" } },
      delivery_challan: { model: DeliveryChallan, search: ["dcNumber", "customer"], statusField: "status", dateField: "createdAt",
        fields: { number: "dcNumber", customer: "customer", status: "status", deliveryDate: "deliveryDate" } },
    }),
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
        return readResult(String(args.entity), r.rows.map(summariseRow), r.count, r.total != null ? { sum: r.total } : {});
      },
    },
    get_customer: {
      spec: {
        name: "get_customer",
        description: "Get one customer's contact and tax details by id (find the id with erp_query or search first).",
        parameters: { type: "object", properties: { customerId: text("Customer id") }, required: ["customerId"], additionalProperties: false },
      },
      async run(args, scope) {
        const c = await getCustomerViaRoute(args.customerId, scope);
        return "error" in c ? c : readResult("customer", [c]);
      },
    },
  },
  write: {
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
  },
};
