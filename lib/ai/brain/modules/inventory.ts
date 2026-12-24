import mongoose from "mongoose";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import InventoryItem from "@/models/inventory/InventoryItem";
import StockTransfer from "@/models/inventory/StockTransfer";
import StockMove from "@/models/inventory/StockMove";
import Batch from "@/models/inventory/Batch";
import InventoryOrder from "@/models/inventory/InventoryOrder";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { DOCUMENT_STATUS, STOCK_LEVEL_STATUS } from "@/lib/constants/statuses";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { reorderItems } from "@/lib/inventory/reorderItems";
import { inventoryMetrics, LOW_STOCK_THRESHOLD } from "@/lib/inventory/summaryMetrics";
import { lookupTool, type EntitySpec } from "../lookup";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { text, boolean, readResult, REF_NOTE, isStepRef, type BrainModule, type ReadTool } from "../tools";

const transfer = (operationType: string): EntitySpec => ({
  model: StockTransfer, filter: { "header.operationType": operationType }, search: ["header.name", "header.sourceDocument"], statusField: "status", dateField: "header.scheduledDate",
  sort: { "header.scheduledDate": -1 }, fields: { number: "header.name", status: "status", scheduledDate: "header.scheduledDate", sourceDocument: "header.sourceDocument", lines: "operations_tab" },
  links: { partnerId: "header.partnerId" },
});

/** Stored inventory orders use the Orders screen's statuses, which aren't in the schema enum, so each is named or the lookup would refuse it. */
const screenStatus = (status: string) => ({ filter: () => ({ status }), label: status });
const pendingOrders = { filter: () => ({ status: { $in: ["pending", DOCUMENT_STATUS.PENDING_APPROVAL] } }), label: "pending" };
const ORDER_STATUSES = { pending: pendingOrders, pending_approval: pendingOrders, processing: screenStatus("processing"), fulfilled: screenStatus("fulfilled"), shipped: screenStatus("shipped"), delivered: screenStatus("delivered") };

const LOOKUP_DESCRIPTION = "List or count products, warehouses, inventory items (with reorder levels), goods receipts, deliveries, internal transfers, stock moves, batches and inventory orders. For items, status reorder means quantity at or below the reorder level. Inventory orders can be filtered by pending (which includes awaiting approval), processing, fulfilled, shipped or delivered. Date filters on batches use the expiry date.";
const LOOKUP_ENTITIES: Record<string, EntitySpec> = {
  product: { model: Product, search: ["header.name", "tab_general_information.default_code"], statusField: "status", dateField: "createdAt",
    fields: { name: "header.name", code: "tab_general_information.default_code", salePrice: "tab_general_information.list_price", cost: "tab_general_information.standard_price", canBePurchased: "header.purchase_ok", status: "status" } },
  warehouse: { model: Warehouse, search: ["name", "warehouseCode", "location"], statusField: "status", dateField: "createdAt",
    fields: { name: "name", code: "warehouseCode", location: "location", type: "type", capacity: "capacity", utilization: "currentUtilization", manager: "manager" } },
  item: { model: InventoryItem, search: ["name", "itemCode", "category"], statusField: "status", statusGroups: { reorder: { filter: () => ({ $expr: { $lte: ["$quantity", "$reorderLevel"] } }) } }, dateField: "lastRestocked",
    fields: { name: "name", code: "itemCode", category: "category", quantity: "quantity", unit: "unit", reorderLevel: "reorderLevel", warehouse: "warehouse", status: "status" } },
  batch: { model: Batch, search: ["batchNumber", "lotNumber", "itemCode", "itemName", "supplier"], statusField: "status", dateField: "expiryDate",
    fields: { number: "batchNumber", lot: "lotNumber", itemCode: "itemCode", item: "itemName", quantity: "quantity", manufactured: "manufactureDate", expiry: "expiryDate", warehouse: "warehouse", status: "status", supplier: "supplier" } },
  inventory_order: { model: InventoryOrder, search: ["orderNumber", "customerName", "trackingNumber"], statusField: "status", statusGroups: ORDER_STATUSES, dateField: "orderDate", amountField: "totalAmount", sort: { orderDate: -1 },
    fields: { number: "orderNumber", customer: "customerName", date: "orderDate", expectedDelivery: "expectedDeliveryDate", total: "totalAmount", status: "status", warehouse: "warehouse", tracking: "trackingNumber", items: "items" } },
  receipt: transfer("incoming"),
  delivery: transfer("outgoing"),
  internal_transfer: transfer("internal"),
  stock_move: { model: StockMove, search: ["reference", "lines.productName"], statusField: "moveStatus", dateField: "createdAt",
    fields: { reference: "reference", moveType: "moveType", status: "moveStatus", date: "createdAt", lines: "lines" } },
};
const storedLookup = lookupTool("inventory_lookup", LOOKUP_DESCRIPTION, LOOKUP_ENTITIES);

/** F60: the kernel stock engine keeps no quantity or status on an item, so there both come from the kernel's stock. */
const inventoryLookup: ReadTool = {
  ...storedLookup,
  async run(args, scope) {
    if (args.entity !== "item" || !(await isKernelModuleEnabled(scope.tenantId, "inventory"))) return storedLookup.run(args, scope);
    const items = await reorderItems(scope.tenantId);
    const having = (test: (i: any) => boolean) => ({ filter: () => ({ _id: { $in: items.filter(test).map((i) => i._id) } }) });
    const status = Object.fromEntries([STOCK_LEVEL_STATUS.IN_STOCK, STOCK_LEVEL_STATUS.LOW_STOCK, STOCK_LEVEL_STATUS.OUT_OF_STOCK].map((s) => [s, having((i) => i.status === s)]));
    // No statusField: the stored status is stale, so it can't be matched or grouped on.
    const item = { ...LOOKUP_ENTITIES.item, statusField: undefined, statusGroups: { ...status, reorder: having((i) => i.quantity <= i.reorderLevel) } };
    const result = await lookupTool("inventory_lookup", LOOKUP_DESCRIPTION, { ...LOOKUP_ENTITIES, item }).run(args, scope);
    const live = new Map(items.map((i) => [String(i._id), i]));
    for (const row of "rows" in result ? result.rows : []) {
      const i = live.get(row.id);
      if (i) Object.assign(row, { quantity: i.quantity, status: i.status });
    }
    return result;
  },
};

/** Inventory reads and writes. Gated like /api/inventory (inventory, admin, master-admin). */
export const inventory: BrainModule = {
  module: "inventory",
  write: {
    create_goods_receipt: {
      action: "create_goods_receipt",
      exportedProperties: ["id", "purchaseOrder", "status", "qcStatus"],
      describeDependent(args, refLabel) {
        const po = refLabel(args.purchaseOrderId) ?? refLabel(args.purchaseOrder) ?? (args.purchaseOrder ? `purchase order ${args.purchaseOrder}` : "purchase order (not given)");
        const target = args.supplierName ? `${po} (supplier: ${args.supplierName})` : po;
        const lines: any[] = Array.isArray(args.lines) ? args.lines : [];
        const scopeDesc = args.receiveAll
          ? "all remaining items"
          : lines.length
            ? lines.map((l) => `${l.qty ?? "?"} × ${l.product || (l.productId ? refLabel(l.productId) ?? l.productId : "item")}`).join("; ")
            : "pending items";
        return `Record goods received (${scopeDesc}) against ${target}. Saved as "Goods received — QC pending"; stock and PO received quantities change only after human QC and GRN approval on the Receipts screen.`;
      },
      async precheck(args, scope) {
        if (!args.purchaseOrder && !args.supplierName) {
          return { ask: "Which purchase order (or supplier) are the goods being received against?" };
        }
        if (args.purchaseOrder && !isStepRef(args.purchaseOrder)) {
          const poFilter: Record<string, unknown> = { tenantId: scope.tenantId };
          if (mongoose.isValidObjectId(args.purchaseOrder)) {
            poFilter._id = args.purchaseOrder;
          } else {
            poFilter.name = new RegExp(`^${escapeRegex(String(args.purchaseOrder).trim())}$`, "i");
          }
          const po = await PurchaseOrder.findOne(poFilter).select("name status").lean<any>();
          if (po && ![DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED].includes(po.status)) {
            return { ask: `Purchase order ${po.name} is ${String(po.status).replace(/_/g, " ")}; goods can only be received against an approved purchase order.` };
          }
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
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const r = await StockTransfer.findOne({ _id: id, tenantId }).select("status qcStatus header").lean<any>();
        if (!r || r.status !== DOCUMENT_STATUS.PENDING_APPROVAL || r.qcStatus !== "pending") return false;
        if (args.purchaseOrder && typeof args.purchaseOrder === "string" && !mongoose.isValidObjectId(args.purchaseOrder)) {
          if (r.header?.sourceDocument && r.header.sourceDocument.toLowerCase() !== args.purchaseOrder.trim().toLowerCase()) return false;
        }
        return true;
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
  },
  read: {
    inventory_summary: {
      spec: {
        name: "inventory_summary",
        description: "Inventory totals, the same figures as the Inventory dashboard: product count, total stock value (on-hand quantity × standard price), how many products are low on stock, and the lowest ones by name. Low means a stock record at or below lowStockThreshold; a product with no stock record at all is not counted. productCount 0 means nothing is recorded yet: report the three zeros and say stock health can't be assessed. Never call stock healthy. Use for valuation and 'what is running low' questions. inventoryItemCount is the separate inventory item list, which the product figures do not include: never say no inventory exists while it is above zero.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      async run(_args, scope) {
        const { productCount, totalValue, lowStockCount, lowestStock } = await inventoryMetrics(scope.tenantId);
        const inventoryItemCount = await InventoryItem.countDocuments({ tenantId: scope.tenantId }).maxTimeMS(5000);
        const named = await Product.find({ tenantId: scope.tenantId, _id: { $in: lowestStock.map((l) => l._id) } }).select("header.name tab_general_information.default_code").maxTimeMS(5000).lean<any[]>();
        const byId = new Map(named.map((p) => [String(p._id), p]));
        const lowestProducts = lowestStock.flatMap((l) => {
          const p = byId.get(String(l._id));
          return p ? [{ name: p.header?.name, code: p.tab_general_information?.default_code, onHand: l.quantity }] : [];
        });
        return readResult("inventory_summary", [{ id: "inventory_summary", productCount, inventoryItemCount, stockValue: totalValue, lowStockCount, lowStockThreshold: LOW_STOCK_THRESHOLD, lowestProducts }]);
      },
    },
    inventory_lookup: inventoryLookup,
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
    // PLT-11 (CM03 p. 15): Aupulens' module tool name; same ledger on-hand reader as stock_level.
    get_stock: {
      spec: {
        name: "get_stock",
        description: "On-hand stock of a product by name, code or productId (the Inventory stock screen's ledger total).",
        parameters: { type: "object", properties: { product: text("Product name or code"), productId: text("Product id") }, additionalProperties: false },
      },
      async run(args, scope) {
        const r = await inventory.read!.stock_level.run(args, scope);
        return "error" in r ? r : { ...r, entity: "stock" };
      },
    },
  },
};
