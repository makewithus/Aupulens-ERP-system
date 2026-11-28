import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Stock from "@/models/inventory/Stock";
import Product from "@/models/inventory/Product"; // Ensure Product model is registered
import Warehouse from "@/models/inventory/Warehouse";
import { checkNegativeStockGuard } from "@/lib/inventory/stockGuard";
import { EFFECTIVE_QUANTITY, NOT_RESERVED } from "@/lib/inventory/stockQuantity";
import {
  DEFAULT_WAREHOUSE_NAME,
  mergeWarehouseStockRows,
  NORMALIZED_WAREHOUSE_EXPR,
} from "@/lib/inventory/warehouseNormalization";

export async function GET(req: Request) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // Aggregate stock by product
    const stockLevels = await Stock.aggregate([
      { $match: { tenantId, ...NOT_RESERVED } },
      {
        $group: {
          _id: "$product",
          totalQuantity: { $sum: EFFECTIVE_QUANTITY },
        },
      },
    ]);

    // Convert array to map for easy frontend lookup
    // { "prodId": 50, ... }
    const stockMap: Record<string, number> = {};
    stockLevels.forEach((item) => {
      if (item._id) {
        stockMap[item._id.toString()] = item.totalQuantity;
      }
    });

    // Aggregate warehouse breakdown + catalog products for consistent Stock Tracking & Analytics
    const InventoryItem = (await import("@/models/inventory/InventoryItem")).default;
    const [items, products, stockByWarehouse] = await Promise.all([
      InventoryItem.find({ tenantId }).lean(),
      Product.find({ tenantId }).lean(),
      Stock.aggregate([
        { $match: { tenantId, ...NOT_RESERVED } },
        {
          $addFields: {
            normalizedWarehouse: NORMALIZED_WAREHOUSE_EXPR,
          },
        },
        {
          $group: {
            _id: {
              product: "$product",
              warehouse: "$normalizedWarehouse",
            },
            quantity: { $sum: EFFECTIVE_QUANTITY },
          },
        },
      ]),
    ]);

    const invByCode = new Map<string, any>();
    for (const inv of items as any[]) {
      if (inv.itemCode) invByCode.set(String(inv.itemCode), inv);
    }

    const whRowsByProduct = mergeWarehouseStockRows(stockByWarehouse as any[]);

    const TYPE_LABELS: Record<string, string> = {
      consu: "Consumable",
      combo: "Combo",
      storable: "Storable",
    };

    const catalogItems: Array<{
      _id: string;
      productId: string;
      itemCode: string;
      name: string;
      category: string;
      quantity: number;
      warehouse: string;
      unitCost: number;
      totalValue: number;
      hasStockRecords: boolean;
    }> = [];

    for (const prod of products as any[]) {
      const pType = prod.tab_general_information?.type;
      if (pType === "service") continue;

      const pid = String(prod._id);
      const itemCode = String(prod.tab_general_information?.default_code || pid);
      const linkedInv = invByCode.get(itemCode);
      const category =
        (linkedInv?.category && linkedInv.category !== "General" ? linkedInv.category : null) ||
        TYPE_LABELS[pType] ||
        "General";
      const unitCost = Math.max(0, Number(prod.tab_general_information?.standard_price) || 0);
      const whRows = whRowsByProduct.get(pid);

      if (whRows && whRows.length > 0) {
        for (const wr of whRows) {
          const qty = Number(wr.quantity) || 0;
          catalogItems.push({
            _id: `${pid}:${wr.warehouse}`,
            productId: pid,
            itemCode,
            name: prod.header?.name || "Unnamed Product",
            category,
            quantity: qty,
            warehouse: wr.warehouse,
            unitCost,
            totalValue: qty === 0 ? 0 : qty * unitCost,
            hasStockRecords: true,
          });
        }
      } else {
        const qty = Number(stockMap[pid] ?? 0) || 0;
        catalogItems.push({
          _id: pid,
          productId: pid,
          itemCode,
          name: prod.header?.name || "Unnamed Product",
          category,
          quantity: qty,
          warehouse: DEFAULT_WAREHOUSE_NAME,
          unitCost,
          totalValue: qty === 0 ? 0 : qty * unitCost,
          hasStockRecords: false,
        });
      }
    }

    return NextResponse.json({
      stock: stockMap,
      items,
      catalogItems,
    });
  } catch (error) {
    console.error("Error fetching stock levels:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { productId, quantity, reference, notes, type, warehouse } = body;

    if (!productId || quantity === undefined) {
      return NextResponse.json(
        { error: "Product and Quantity are required" },
        { status: 400 },
      );
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    if (!mongoose.isValidObjectId(productId)) {
      return NextResponse.json({ error: "Invalid product ID format" }, { status: 400 });
    }

    const productExists = await Product.exists({ _id: productId, tenantId });
    if (!productExists) {
      return NextResponse.json({ error: "Product was not found in your workspace" }, { status: 400 });
    }

    let warehouseName = warehouse;
    if (warehouse) {
      const wh = await Warehouse.findOne({
        tenantId,
        $or: [
          { name: warehouse },
          { warehouseCode: warehouse },
          ...(mongoose.isValidObjectId(warehouse) ? [{ _id: warehouse }] : []),
        ],
      }).select("name").lean<{ name?: string }>();
      if (!wh) {
        return NextResponse.json(
          { error: `Warehouse "${warehouse}" was not found in your workspace` },
          { status: 400 },
        );
      }
      warehouseName = wh.name;
    }

    const guard = await checkNegativeStockGuard(tenantId, productId, Number(quantity));
    if (guard.ok === false) {
      return NextResponse.json({ error: guard.message }, { status: 400 });
    }

    const stockEntry = await Stock.create({
      product: productId,
      quantity, // Can be positive or negative
      type: type || "adjustment",
      reference: reference || "Manual Adjustment",
      notes,
      warehouse: warehouseName,
      tenantId,
      createdBy: session.user.id,
    });

    return NextResponse.json(stockEntry, { status: 201 });
  } catch (error: any) {
    console.error("Error creating stock entry:", error);
    return NextResponse.json(
      { error: error.message || "Internal Server Error" },
      { status: 500 },
    );
  }
}
