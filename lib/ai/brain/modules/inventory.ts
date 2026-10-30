import mongoose from "mongoose";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import InventoryItem from "@/models/inventory/InventoryItem";
import StockTransfer from "@/models/inventory/StockTransfer";
import StockMove from "@/models/inventory/StockMove";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { lookupTool, type EntitySpec } from "../lookup";
import { text, readResult, type BrainModule } from "../tools";

const transfer = (operationType: string): EntitySpec => ({
  model: StockTransfer, filter: { "header.operationType": operationType }, search: ["header.name", "header.sourceDocument"], statusField: "status", dateField: "header.scheduledDate",
  sort: { "header.scheduledDate": -1 }, fields: { number: "header.name", status: "status", scheduledDate: "header.scheduledDate", sourceDocument: "header.sourceDocument", lines: "operations_tab" },
  links: { partnerId: "header.partnerId" },
});

/** Inventory reads. Writes (adjustments, receipts) come in later, separately reviewed batches. */
export const inventory: BrainModule = {
  module: "inventory",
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
