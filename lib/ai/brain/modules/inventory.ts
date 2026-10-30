import mongoose from "mongoose";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import InventoryItem from "@/models/inventory/InventoryItem";
import StockTransfer from "@/models/inventory/StockTransfer";
import StockMove from "@/models/inventory/StockMove";
import Stock from "@/models/inventory/Stock";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { lookupTool, type EntitySpec } from "../lookup";
import { text, boolean, readResult, REF_NOTE, type BrainModule } from "../tools";

const transfer = (operationType: string): EntitySpec => ({
  model: StockTransfer, filter: { "header.operationType": operationType }, search: ["header.name", "header.sourceDocument"], statusField: "status", dateField: "header.scheduledDate",
  sort: { "header.scheduledDate": -1 }, fields: { number: "header.name", status: "status", scheduledDate: "header.scheduledDate", sourceDocument: "header.sourceDocument", lines: "operations_tab" },
  links: { partnerId: "header.partnerId" },
});

/** Inventory reads and writes. Gated like /api/inventory (inventory, admin, master-admin). */
export const inventory: BrainModule = {
  module: "inventory",
  write: {
    create_goods_receipt: {
      action: "create_goods_receipt",
      async precheck(args) {
        if (!args.purchaseOrder && !args.supplierName) {
          return { ask: "Which purchase order (or supplier) are the goods being received against?" };
        }
        if (!args.receiveAll && (!Array.isArray(args.lines) || !args.lines.length)) {
          return { ask: "Which items and quantities were received? (Or say to receive everything still pending.)" };
        }
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        const noQty = lines.filter((l) => !(Number(l?.qty) > 0)).map((l) => l?.product || "a product");
        if (noQty.length && !args.receiveAll) {
          return { ask: `How many of ${noQty.join(", ")} were received?` };
        }
        return undefined;
      },
      verify: async (id, _args, tenantId) => {
        const r = await StockTransfer.findOne({ _id: id, tenantId }).select("status qcStatus").lean<{ status?: string; qcStatus?: string }>();
        return r?.status === DOCUMENT_STATUS.PENDING_APPROVAL && r?.qcStatus === "pending";
      },
      spec: {
        name: "create_goods_receipt",
        description: "Record goods received against an approved purchase order. Saved in 'Goods received — QC pending' state for human inspection on the Receipts screen. Stock levels and PO received quantities DO NOT change until a person passes QC and posts the GRN. Never approves QC or posts GRN. Set receiveAll to true to receive all remaining pending items, or specify lines with product and qty.",
        parameters: {
          type: "object",
          properties: {
            purchaseOrder: text("Purchase order number, e.g. PO/2026/0001"),
            supplierName: text("Supplier name, if purchase order number is unknown"),
            receiveAll: boolean("True to receive all remaining ordered items on the purchase order"),
            lines: {
              type: "array",
              description: "Items received, if not receiving all remaining items",
              items: {
                type: "object",
                properties: {
                  product: text("Product name or code"),
                  productId: text(`Product id, if known. ${REF_NOTE}`),
                  qty: { type: "number", description: "Quantity received (must be positive and not exceed remaining ordered quantity)" },
                },
                required: ["qty"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
    create_stock_adjustment: {
      action: "create_stock_adjustment",
      async precheck(args) {
        if (!args.product && !args.productId) {
          return { ask: "Which product would you like to adjust stock for?" };
        }
        if (!args.warehouse && !args.warehouseId) {
          return { ask: "Which warehouse should the stock adjustment be applied to?" };
        }
        const qty = Number(args.quantity);
        if (typeof args.quantity === "undefined" || isNaN(qty) || qty === 0) {
          return { ask: "What quantity would you like to adjust? (Positive to increase stock, negative to decrease stock, non-zero)." };
        }
        if (!args.reason || typeof args.reason !== "string" || args.reason.trim().length < 3) {
          return { ask: "Please provide a reason for the stock adjustment (e.g. 'Manual inventory count', 'Damaged goods', 'Physical audit reconciliation')." };
        }
        return undefined;
      },
      verify: async (id, _args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const s = await Stock.findOne({ _id: id, tenantId }).select("type quantity").lean<{ type?: string; quantity?: number }>();
        return Boolean(s && s.type === "adjustment" && typeof s.quantity === "number");
      },
      spec: {
        name: "create_stock_adjustment",
        description: "Adjust stock quantity for a product in a warehouse (positive to increase, negative to decrease). Checks negative-stock guards and records a stock ledger adjustment entry with a required audit reason. Always requires user confirmation before posting.",
        parameters: {
          type: "object",
          properties: {
            product: text("Product name or code"),
            productId: text(`Product id, if known. ${REF_NOTE}`),
            warehouse: text("Warehouse name or code"),
            warehouseId: text(`Warehouse id, if known. ${REF_NOTE}`),
            quantity: { type: "number", description: "Adjustment quantity (positive to add stock, negative to deduct stock, cannot be 0)" },
            reason: text("Meaningful reason or note for this stock adjustment (minimum 3 characters, e.g. 'Physical inventory count discrepancy')"),
          },
          required: ["quantity", "reason"],
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    inventory_lookup: lookupTool("inventory_lookup", "List or count products, warehouses, inventory items (with reorder levels), goods receipts, deliveries, internal transfers and stock moves.", {
      product: { model: Product, search: ["header.name", "tab_general_information.default_code"], statusField: "status", dateField: "createdAt",
        fields: { name: "header.name", code: "tab_general_information.default_code", salePrice: "tab_general_information.list_price", cost: "tab_general_information.standard_price", canBePurchased: "header.purchase_ok", status: "status" } },
      warehouse: { model: Warehouse, search: ["name", "warehouseCode", "location"], statusField: "status", dateField: "createdAt",
        fields: { name: "name", code: "warehouseCode", location: "location", type: "type", capacity: "capacity", utilization: "currentUtilization", manager: "manager" } },
      item: { model: InventoryItem, search: ["name", "itemCode", "category"], statusField: "status", dateField: "lastRestocked",
        fields: { name: "name", code: "itemCode", category: "category", quantity: "quantity", unit: "unit", reorderLevel: "reorderLevel", warehouse: "warehouse", status: "status" } },
      receipt: transfer("incoming"),
      delivery: transfer("outgoing"),
      internal_transfer: transfer("internal"),
      stock_move: { model: StockMove, search: ["reference", "lines.productName"], statusField: "moveStatus", dateField: "createdAt",
        fields: { reference: "reference", moveType: "moveType", status: "moveStatus", date: "createdAt", lines: "lines" } },
    }),
    stock_level: {
      spec: {
        name: "stock_level",
        description: "Current on-hand stock of products (the same ledger total the Inventory stock screen shows). Give a product name or code, or a productId from a lookup.",
        parameters: { type: "object", properties: { product: text("Product name or code"), productId: text("Product id") }, additionalProperties: false },
      },
      async run(args, scope) {
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.productId) {
          if (!mongoose.isValidObjectId(args.productId)) return { error: "productId must be an id from an earlier lookup." };
          filter._id = args.productId;
        } else if (args.product) {
          const rx = { $regex: escapeRegex(String(args.product).slice(0, 100)), $options: "i" };
          filter.$or = [{ "header.name": rx }, { "tab_general_information.default_code": rx }];
        } else return { error: "Which product? Give its name or code." };
        const products = await Product.find(filter).select("header.name tab_general_information.default_code").limit(10).maxTimeMS(5000).lean<any[]>();
        const rows = await Promise.all(products.map(async (p) => ({
          id: String(p._id), name: p.header?.name, code: p.tab_general_information?.default_code, onHand: await getOnHandQuantity(scope.tenantId, String(p._id)),
        })));
        return readResult("stock_level", rows);
      },
    },
  },
};
