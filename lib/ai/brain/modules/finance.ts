import mongoose from "mongoose";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";
import { customerName, escapeRegex } from "@/lib/ai/erpQuery";
import { lookupTool } from "../lookup";
import { text, readResult, type BrainModule } from "../tools";

/**
 * Purchasing reads, gated like /api/finance/purchase-orders (finance, admin). Suppliers are Customer records that
 * purchase orders point at (PurchaseOrder.partnerId → Customer), not the separate admin Vendor register.
 */
export const finance: BrainModule = {
  module: "finance",
  read: {
    purchase_lookup: lookupTool("purchase_lookup", "List, count or total purchase orders. Each order's lines show ordered (productQty) and received (receivedQty) quantities, so pending receipts are lines where received < ordered.", {
      purchase_order: { model: PurchaseOrder, search: ["name"], statusField: "status", dateField: "dateOrder", amountField: "totals.amountTotal", sort: { dateOrder: -1 },
        fields: { number: "name", date: "dateOrder", total: "totals.amountTotal", status: "status", lines: "orderLines" }, links: { supplierId: "partnerId" } },
    }, { supplierId: { model: Customer, search: ["header.name", "header.displayName", "header.companyName"] } }),
    supplier_lookup: {
      spec: {
        name: "supplier_lookup",
        description: "Find suppliers (the parties purchase orders are placed with), with their purchase-order count and open orders.",
        parameters: { type: "object", properties: { name: text("Supplier name, optional") }, additionalProperties: false },
      },
      async run(args, scope) {
        const ids = await PurchaseOrder.distinct("partnerId", { tenantId: scope.tenantId });
        const filter: Record<string, unknown> = { tenantId: scope.tenantId, _id: { $in: ids } };
        if (args.name) {
          const rx = { $regex: escapeRegex(String(args.name).slice(0, 100)), $options: "i" };
          filter.$or = [{ "header.name": rx }, { "header.displayName": rx }, { "header.companyName": rx }];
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
