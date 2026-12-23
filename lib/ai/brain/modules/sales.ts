import mongoose from "mongoose";
import { executeErpQuery, customerName } from "@/lib/ai/erpQuery";
import { findCustomerDuplicates } from "@/lib/ai/customerDuplicates";
import { normalizeInvoiceLines, computeQuotationStateSignature } from "@/lib/ai/commandActions";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { isValidEmail, isValidPhone } from "@/lib/sales/customerValidation";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import Payment from "@/models/sales/Payment";
import Subscription from "@/models/sales/Subscription";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import { foreignAmount, inr } from "@/lib/accounting/fxRate";
import { invoiceOutstandingInrExpression, issuedInvoiceFilter, unpaidInvoiceFilter } from "@/lib/sales/invoiceEligibility";
import { lookupTool } from "../lookup";
import { getCustomerViaRoute } from "../routeAdapter";
import { text, REF_NOTE, exists, idOf, isStepRef, readResult, type BrainModule, type WriteTool } from "../tools";

const summariseRow = (r: any) => ({
  id: String(r._id),
  number: r.number || r.quoteNumber || r.header?.name,
  customer: r.customerName,
  customerId: idOf(r.customerId),
  name: r.header ? customerName(r) : undefined,
  amount: (r.totalAmount != null ? inr(r, r.totalAmount) : undefined) ?? r.totals?.amountTotal ?? r.tab_general_information?.list_price,
  originalAmount: foreignAmount(r, r.totalAmount),
  status: r.status || r.salesOrderStatus,
});

/** Brain decision on likely existing customers (shared rule: lib/ai/customerDuplicates.ts). Never merges or changes them. */
async function customerDuplicateCheck(args: Record<string, any>, tenantId: string): Promise<{ ask?: string; note?: string } | undefined> {
  if (args.email && !isValidEmail(String(args.email))) {
    return { ask: `Invalid email address format "${args.email}". Please provide a valid email.` };
  }
  if (args.phone && !isValidPhone(String(args.phone))) {
    return { ask: `Invalid phone number format "${args.phone}". Phone number must contain 7 to 15 digits.` };
  }
  const matches = await findCustomerDuplicates(args, tenantId);
  if (!matches.length) return undefined;
  const shown = matches.slice(0, 3).map((m) => m.line).join("\n");
  if (args.confirmNew === true) return { note: `(You confirmed this is a separate customer from:\n${shown})` };
  if (matches.every((m) => m.differs)) return { note: `(Another customer with this name exists with different contact details, so this creates a separate customer:\n${shown})` };
  return { ask: `A customer that looks the same already exists in your workspace:\n${shown}\nDo you mean this existing customer, or should I create a separate new customer?` };
}

const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

const LINE_ITEMS = {
  type: "array",
  items: { type: "object", properties: { name: text("Item"), qty: { type: "number" }, unitPrice: { type: "number" }, taxRate: { type: "number", description: "GST %" } }, required: ["name", "qty", "unitPrice"], additionalProperties: false },
};

/**
 * Shared by draft invoices and quotes, whose actions both use normalizeInvoiceLines + computeInvoiceTotals. Those
 * default a missing price to ₹0, quantity to 1 and GST to 0%, so: ask for the customer and prices, say what was
 * defaulted, and summarise a dependent step with the same totals the action will save.
 */
function draftDocument(kind: string, tail: string): Pick<WriteTool, "precheck" | "describeDependent"> {
  return {
    async precheck(args, scope) {
      if (!args.customerId && !args.customerName) return { ask: `Which customer is this ${kind} for?` };
      if (args.customerId && !isStepRef(args.customerId)) {
        if (!mongoose.isValidObjectId(args.customerId) || !(await Customer.exists({ _id: args.customerId, tenantId: scope.tenantId }))) {
          return { ask: "Customer not found in your workspace." };
        }
      }
      const lines: any[] = Array.isArray(args.lineItems) ? args.lineItems : [];
      if (!lines.length) return { ask: `Which items should the ${kind} include (name, quantity and price)?` };
      const unpriced = lines.filter((l) => !(Number(l?.unitPrice) > 0)).map((l) => l?.name || "an item");
      if (unpriced.length) return { ask: `What is the unit price for ${unpriced.join(", ")}?` };
      const noTax = lines.filter((l) => l?.taxRate === undefined).map((l) => l.name);
      const noQty = lines.filter((l) => l?.qty === undefined).map((l) => l.name);
      const notes = [noTax.length && `GST not given for ${noTax.join(", ")}: saved as 0%.`, noQty.length && `Quantity not given for ${noQty.join(", ")}: 1 will be used.`].filter(Boolean);
      return notes.length ? { note: `(${notes.join(" ")})` } : undefined;
    },
    describeDependent(args, refLabel) {
      const customer = refLabel(args.customerId) ?? (args.customerName ? `"${args.customerName}"` : "a customer (not given)");
      try {
        const lines = normalizeInvoiceLines(args);
        const totals = computeInvoiceTotals({ lineItems: lines, itemLevelDiscountPercent: 0, additionalCharges: [], extraDiscount: 0, extraDiscountMode: "amount", roundOff: false, tdsRate: 0, tcsRate: 0 });
        const items = lines.map((l) => `${l.qty} × ${l.name} at ${rupees(l.unitPrice)}${l.taxRate ? ` + ${l.taxRate}% GST` : ""}`).join("; ");
        return `Create a DRAFT ${kind} for ${customer}: ${items}. Total ${rupees(totals.totalAmount)}. Saved as a draft; ${tail}.`;
      } catch {
        return `Create a DRAFT ${kind} for ${customer}; its items will be checked when it runs.`;
      }
    },
  };
}

export const sales: BrainModule = {
  module: "sales",
  read: {
    sales_lookup: lookupTool("sales_lookup", "List, count, total, rank or break down sales invoices, quotes, sales orders, customer payments, subscriptions and delivery challans, by date, status or customer. For invoices, status unpaid or overdue totals the outstanding balance: group those by customerId for who owes the most.", {
      invoice: { model: SalesInvoice as any, search: ["number"], statusField: "status", dateField: "invoiceDate", amountField: "totalAmount", foreignCurrency: true, sort: { invoiceDate: -1 },
        statusGroups: {
          unpaid: { filter: () => unpaidInvoiceFilter(), amount: invoiceOutstandingInrExpression },
          overdue: { filter: (now) => unpaidInvoiceFilter(now), amount: invoiceOutstandingInrExpression },
          issued: { filter: () => issuedInvoiceFilter() },
        },
        fields: { number: "number", date: "invoiceDate", dueDate: "dueDate", total: "totalAmount", status: "status" }, links: { customerId: "customerId" } },
      quote: { model: SalesQuotation, search: ["quoteNumber"], statusField: "status", dateField: "quoteDate", amountField: "totalAmount", sort: { quoteDate: -1 },
        fields: { number: "quoteNumber", date: "quoteDate", total: "totalAmount", status: "status" }, links: { customerId: "customerId" } },
      sales_order: { model: SaleOrder, search: ["header.name"], statusField: "status", dateField: "header.dateOrder", amountField: "totals.amountTotal", sort: { "header.dateOrder": -1 },
        fields: { number: "header.name", date: "header.dateOrder", total: "totals.amountTotal", status: "status" }, links: { customerId: "header.partnerId" } },
      payment: { model: Payment, search: ["paymentNumber", "reference"], statusField: "status", dateField: "paymentDate", amountField: "amountReceived", foreignCurrency: true, sort: { paymentDate: -1 },
        fields: { number: "paymentNumber", date: "paymentDate", amount: "amountReceived", mode: "mode", status: "status", reference: "reference" }, links: { customerId: "customerId" } },
      subscription: { model: Subscription, search: ["number", "profileName", "referenceNumber"], statusField: "status", dateField: "startDate", amountField: "totalAmount", sort: { startDate: -1 },
        fields: { number: "number", name: "profileName", amount: "totalAmount", status: "status", startDate: "startDate", nextBillingOn: "nextBillingOn" }, links: { customerId: "customerId" } },
      delivery_challan: { model: DeliveryChallan, search: ["dcNumber", "customer"], statusField: "status", dateField: "createdAt",
        fields: { number: "dcNumber", customer: "customer", status: "status", deliveryDate: "deliveryDate" } },
    }, { customerId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] } }),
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
      exportedProperties: ["id", "name", "email", "phone", "gstin", "is_company"],
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const c = await Customer.findOne({ _id: id, tenantId }).select("header contact_details").lean<any>();
        if (!c || !c.header?.name) return false;
        if (args.name && c.header.name.trim().toLowerCase() !== String(args.name).trim().toLowerCase()) return false;
        if (args.email && c.contact_details?.email && c.contact_details.email.trim().toLowerCase() !== String(args.email).trim().toLowerCase()) return false;
        return true;
      },
      precheck: (args, scope) => customerDuplicateCheck(args, scope.tenantId),
      spec: {
        name: "create_customer",
        description: "Create a new customer. If a matching customer already exists you will be told; then ask the user whether they mean the existing customer or a new one.",
        parameters: {
          type: "object",
          properties: {
            name: text("Customer name"), is_company: { type: "boolean", description: "true for a business, false for an individual" }, email: text("Email"), phone: text("Phone"), gstin: text("GSTIN"), pan: text("PAN"),
            confirmNew: { type: "boolean", description: "Set true ONLY if the user, after being told about a matching existing customer, explicitly said this is a different, new customer." },
          },
          required: ["name"], additionalProperties: false,
        },
      },
    },
    update_customer: {
      action: "update_customer",
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const c = await Customer.findOne({ _id: id, tenantId }).select("header contact_details gstin pan").lean<any>();
        if (!c || !c.header?.name) return false;
        const changes = args.changes ?? {};
        if (changes.email && c.contact_details?.email?.toLowerCase() !== String(changes.email).trim().toLowerCase()) return false;
        if (changes.phone && c.contact_details?.phone !== String(changes.phone).trim()) return false;
        return true;
      },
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
      exportedProperties: ["id", "invoiceNumber", "totalAmount", "status", "customerId"],
      ...draftDocument("sales invoice", "nothing is posted to the ledger"),
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const inv = await SalesInvoice.findOne({ _id: id, tenantId }).select("status customerId lineItems totalAmount").lean<any>();
        if (!inv || inv.status !== "draft") return false;
        if (args.customerId && mongoose.isValidObjectId(args.customerId) && String(inv.customerId) !== String(args.customerId)) return false;
        if (Array.isArray(args.lineItems) && inv.lineItems?.length !== args.lineItems.length) return false;
        if (Array.isArray(args.lineItems) && args.lineItems.length > 0) {
          try {
            const lines = normalizeInvoiceLines(args);
            const totals = computeInvoiceTotals({ lineItems: lines, itemLevelDiscountPercent: 0, additionalCharges: [], extraDiscount: 0, extraDiscountMode: "amount", roundOff: false, tdsRate: 0, tcsRate: 0 });
            if (Math.abs((Number(inv.totalAmount) || 0) - totals.totalAmount) > 0.01) return false;
          } catch {
            if (!(Number(inv.totalAmount) >= 0)) return false;
          }
        }
        return true;
      },
      spec: {
        name: "create_invoice",
        description: "Create a DRAFT sales invoice (nothing is posted to the ledger; the user reviews and issues it).",
        parameters: {
          type: "object",
          properties: { customerName: text("Existing customer's exact name"), customerId: text(`Customer id, if known. ${REF_NOTE}`), lineItems: LINE_ITEMS, reference: text("Reference"), notes: text("Notes") },
          required: ["lineItems"], additionalProperties: false,
        },
      },
    },
    create_sales_order: {
      action: "create_sales_order",
      exportedProperties: ["id", "orderNumber", "totalAmount", "status", "customerId"],
      ...draftDocument("sales order", "nothing is confirmed or shipped"),
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const so = await SaleOrder.findOne({ _id: id, tenantId }).select("salesOrderStatus customerId header.partnerId totals orderLines").lean<any>();
        if (!so || so.salesOrderStatus !== "draft") return false;
        const cid = so.customerId ?? so.header?.partnerId;
        if (args.customerId && mongoose.isValidObjectId(args.customerId) && String(cid) !== String(args.customerId)) return false;
        if (Array.isArray(args.lineItems) && so.orderLines && so.orderLines.length !== args.lineItems.length) return false;
        if (Array.isArray(args.lineItems) && args.lineItems.length > 0) {
          try {
            const lines = normalizeInvoiceLines(args);
            const totals = computeInvoiceTotals({ lineItems: lines, extraDiscount: 0, extraDiscountMode: "amount", tdsRate: 0, tcsRate: 0 } as any);
            const persistedTotal = Number(so.totals?.amountTotal);
            if (Number.isFinite(persistedTotal) && Math.abs(persistedTotal - totals.totalAmount) > 0.01) return false;
          } catch {
            if (!(Number(so.totals?.amountTotal) >= 0)) return false;
          }
        }
        return true;
      },
      spec: {
        name: "create_sales_order",
        description: "Create a DRAFT sales order for a customer. It is saved as a draft for the user to review; nothing is confirmed or shipped.",
        parameters: {
          type: "object",
          properties: {
            customerName: text("Existing customer's exact name"), customerId: text(`Customer id, if known. ${REF_NOTE}`), lineItems: LINE_ITEMS,
            referenceNumber: text("Customer's order reference"), expectedShipmentDate: text("YYYY-MM-DD"), customerNotes: text("Notes for the customer"),
          },
          required: ["lineItems"], additionalProperties: false,
        },
      },
    },
    create_quote: {
      action: "create_quote",
      exportedProperties: ["id", "quoteNumber", "totalAmount", "status", "customerId"],
      ...draftDocument("quote", "nothing is sent to the customer"),
      // Verified as this workspace's draft quote for the customer the step resolved.
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const q = await SalesQuotation.findOne({ _id: id, tenantId }).select("status customerId totalAmount lineItems").lean<any>();
        if (!q || q.status !== "draft") return false;
        if (args.customerId && mongoose.isValidObjectId(args.customerId) && String(q.customerId) !== String(args.customerId)) return false;
        if (Array.isArray(args.lineItems) && q.lineItems && q.lineItems.length !== args.lineItems.length) return false;
        if (Array.isArray(args.lineItems) && args.lineItems.length > 0) {
          try {
            const lines = normalizeInvoiceLines(args);
            const totals = computeInvoiceTotals({ lineItems: lines, itemLevelDiscountPercent: 0, additionalCharges: [], extraDiscount: 0, extraDiscountMode: "amount", roundOff: false, tdsRate: 0, tcsRate: 0 });
            if (Math.abs((Number(q.totalAmount) || 0) - totals.totalAmount) > 0.01) return false;
          } catch {
            if (!(Number(q.totalAmount) >= 0)) return false;
          }
        }
        return true;
      },
      spec: {
        name: "create_quote",
        description: "Create a DRAFT sales quote (quotation / estimate) for a customer. It is saved as a draft for the user to review; nothing is sent to the customer.",
        parameters: {
          type: "object",
          properties: { customerName: text("Existing customer's exact name"), customerId: text(`Customer id, if known. ${REF_NOTE}`), lineItems: LINE_ITEMS, reference: text("Reference"), subject: text("Subject") },
          required: ["lineItems"], additionalProperties: false,
        },
      },
    },
    convert_quote_to_order: {
      action: "convert_quote_to_order",
      exportedProperties: ["id", "orderNumber", "totalAmount", "status", "customerId", "quoteId", "quoteNumber"],
      precheck: async (args, scope) => {
        if (!args.quoteId && !args.quoteNumber) {
          return { ask: "Which quotation should I convert to a sales order? Please provide the quote number or ID." };
        }
        if ((args.quoteId && isStepRef(args.quoteId)) || (args.quoteNumber && isStepRef(args.quoteNumber))) {
          return undefined;
        }
        let quote: any;
        if (args.quoteId) {
          if (!mongoose.isValidObjectId(args.quoteId)) return { ask: "Quotation not found in your workspace." };
          quote = await SalesQuotation.findOne({ _id: args.quoteId, tenantId: scope.tenantId });
        } else if (args.quoteNumber) {
          quote = await SalesQuotation.findOne({ quoteNumber: String(args.quoteNumber).trim(), tenantId: scope.tenantId });
        }
        if (!quote) return { ask: "Quotation not found in your workspace." };

        if (quote.saleOrderId) {
          const so: any = await SaleOrder.findOne({ _id: quote.saleOrderId, tenantId: scope.tenantId }).lean();
          return { ask: `This quotation has already been converted to Sales Order ${so?.header?.name || so?._id || ""}.` };
        }
        if (quote.status === "rejected") {
          return { ask: "Quotation is rejected. A rejected quote cannot be converted to a sales order." };
        }
        if (quote.status === "invoiced") {
          return { ask: "Quotation has already been invoiced." };
        }

        const isExpired = quote.expiryDate && new Date(quote.expiryDate) < new Date();
        if (isExpired) {
          const currentSig = computeQuotationStateSignature(quote);
          if (args.expiryAcknowledgementSignature) {
            // Revalidation (e.g. during confirmPlan): ensure live quotation terms match the acknowledged signature
            if (args.expiryAcknowledgementSignature !== currentSig) {
              return { ask: `Quotation ${quote.quoteNumber} terms or expiry have changed since expiry acknowledgement. Explicit re-acknowledgement is required.` };
            }
          } else {
            // First-time planning: validate genuine explicit user acknowledgement from server-side interaction context (scope.userText)
            const userText = String(scope?.userText || "").trim();
            const qNum = String(quote.quoteNumber || "").trim().toLowerCase();
            const qId = String(quote._id || "").trim().toLowerCase();
            const escapedNum = qNum.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const ackPattern = new RegExp(`(?:convert|proceed with)\\s+expired\\s+quote\\s+(?:${escapedNum}|${qId})`, "i");
            const hasUserConsent = ackPattern.test(userText);

            if (!hasUserConsent) {
              return {
                ask: `Quotation ${quote.quoteNumber} expired on ${new Date(quote.expiryDate).toISOString().slice(0, 10)} (Total: ₹${Number(quote.totalAmount || 0).toLocaleString("en-IN")}). Converting an expired quote will create a CONFIRMED Sales Order based on outdated terms. If you wish to proceed despite the expiry, please reply: 'Convert expired quote ${quote.quoteNumber}'.`,
              };
            }

            // User explicitly consented via typed acknowledgement: bind server-computed SHA-256 signature
            args.expiryAcknowledgementSignature = currentSig;
          }
        }

        const lines = quote.lineItems || [];
        if (!lines.length) return { ask: "Quotation has no line items." };
        return undefined;
      },
      describeDependent: (args, refLabel) => {
        const qRef = refLabel(args.quoteId) ?? (args.quoteNumber ? `"${args.quoteNumber}"` : "the quotation from step 1");
        return `Convert ${qRef} into a CONFIRMED Sales Order. The quote will become ACCEPTED, and an active sales order will be created ready for fulfillment/invoicing.`;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const so: any = await SaleOrder.findOne({ _id: id, tenantId }).select("header.name header.partnerId totals orderLines quoteId salesOrderStatus").lean();
        if (!so || so.salesOrderStatus !== "confirmed") return false;
        if (!so.quoteId) return false;
        const q: any = await SalesQuotation.findOne({ _id: so.quoteId, tenantId }).select("saleOrderId status totalAmount").lean();
        if (!q || String(q.saleOrderId) !== String(id) || q.status !== "accepted") return false;
        if (Math.abs((Number(so.totals?.amountTotal) || 0) - (Number(q.totalAmount) || 0)) > 0.01) return false;
        return true;
      },
      spec: {
        name: "convert_quote_to_order",
        description: "Convert an existing quotation to a CONFIRMED Sales Order. Upon confirmation, the quote becomes Accepted and a Sales Order is created with matching lines and totals. If the quote is expired, explicit user acknowledgement of the expiry is required.",
        parameters: {
          type: "object",
          properties: {
            quoteId: text(`Quotation id to convert. ${REF_NOTE}`),
            quoteNumber: text("Quotation number, e.g. QT-000001"),
          },
          additionalProperties: false,
        },
      },
    },
  },
};
