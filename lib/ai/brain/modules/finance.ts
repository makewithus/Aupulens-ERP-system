import mongoose from "mongoose";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";
import { customerName, escapeRegex } from "@/lib/ai/erpQuery";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, type BrainModule } from "../tools";

/**
 * Purchasing reads, gated like /api/finance/purchase-orders (finance, admin). Suppliers are Customer records that
 * purchase orders point at (PurchaseOrder.partnerId → Customer), not the separate admin Vendor register.
 */
export const finance: BrainModule = {
  module: "finance",
  write: {
    create_purchase_order: {
      action: "create_purchase_order",
      async precheck(args) {
        if (!args.supplierId && !args.supplierName) return { ask: "Which supplier is this purchase order for?" };
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        if (!lines.length) return { ask: "Which products should the purchase order include (product, quantity and price)?" };
        const noQty = lines.filter((l) => !(Number(l?.qty) > 0)).map((l) => l?.product || "a product");
        if (noQty.length) return { ask: `How many of ${noQty.join(", ")} should be ordered?` };
        return undefined;
      },
      verify: async (id, _args, tenantId) => (await PurchaseOrder.findOne({ _id: id, tenantId }).select("status").lean<{ status?: string }>())?.status === "draft",
      spec: {
        name: "create_purchase_order",
        description: "Create a DRAFT purchase order with a supplier for existing products. Pass the supplier and product names or codes exactly as the user gave them: this tool finds them itself, so no lookup is needed first. Nothing is sent to the supplier or received. Unit price defaults to the product's cost price when not given. Tax is the purchase-order module's flat 18%.",
        parameters: {
          type: "object",
          properties: {
            supplierName: text("Supplier's exact name"),
            supplierId: text(`Supplier id, if known. ${REF_NOTE}`),
            lines: {
              type: "array",
              items: { type: "object", properties: { product: text("Product name or code"), productId: text("Product id, if known"), qty: { type: "number" }, unitPrice: { type: "number", description: "Price per unit; omit to use the product's cost price" } }, required: ["qty"], additionalProperties: false },
            },
          },
          required: ["lines"], additionalProperties: false,
        },
      },
    },
  },
  read: {
    purchase_lookup: lookupTool("purchase_lookup", "List, count or total purchase orders. Each order's lines show ordered (productQty) and received (receivedQty) quantities, so pending receipts are lines where received < ordered.", {
      purchase_order: { model: PurchaseOrder, search: ["name"], statusField: "status", dateField: "dateOrder", amountField: "totals.amountTotal", sort: { dateOrder: -1 },
        fields: { number: "name", date: "dateOrder", total: "totals.amountTotal", status: "status", lines: "orderLines" }, links: { supplierId: "partnerId" } },
    }, { supplierId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] } }),
    supplier_lookup: {
      spec: {
        name: "supplier_lookup",
        description: "Find suppliers by name (any customer or company record can be a supplier), with their purchase-order count and open orders. Without a name, lists the parties purchase orders were placed with.",
        parameters: { type: "object", properties: { name: text("Supplier name, optional") }, additionalProperties: false },
      },
      async run(args, scope) {
        // Any customer record can be a supplier (a new one has no purchase orders yet), so a name search covers all of
        // them; without a name, list the parties purchase orders were actually placed with.
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.name) {
          const rx = { $regex: escapeRegex(String(args.name).slice(0, 100)), $options: "i" };
          filter.$or = [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }];
        } else {
          filter._id = { $in: await PurchaseOrder.distinct("partnerId", { tenantId: scope.tenantId }) };
        }
        const suppliers = await Customer.find(filter).select("header contact_details gstin").limit(10).maxTimeMS(5000).lean<any[]>();
        const rows = await Promise.all(suppliers.map(async (s) => {
          const partnerId = new mongoose.Types.ObjectId(String(s._id));
          const [orders, open] = await Promise.all([
            PurchaseOrder.countDocuments({ tenantId: scope.tenantId, partnerId }),
            PurchaseOrder.countDocuments({ tenantId: scope.tenantId, partnerId, status: { $nin: ["closed", "cancelled", "rejected"] } }),
          ]);
          return { id: String(s._id), name: customerName(s), email: s.contact_details?.email, phone: s.contact_details?.phone, gstin: s.gstin, purchaseOrders: orders, openPurchaseOrders: open };
        }));
        return readResult("supplier", rows);
      },
    },
  },
};
