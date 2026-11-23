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
      stockMap[item._id.toString()] = item.totalQuantity;
    });

    // Also retrieve InventoryItem records for analytical dashboards
    const InventoryItem = (await import("@/models/inventory/InventoryItem")).default;
    const items = await InventoryItem.find({ tenantId }).lean();

    return NextResponse.json({
      stock: stockMap,
      items,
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
