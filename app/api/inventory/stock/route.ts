import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Stock from "@/models/inventory/Stock";
import Product from "@/models/inventory/Product"; // Ensure Product model is registered
import Warehouse from "@/models/inventory/Warehouse";
import { checkNegativeStockGuard } from "@/lib/inventory/stockGuard";
import { ensureDefaultLocations, kernelOnHand, kernelStockByWarehouse } from "@/lib/inventory/locations";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createDocument, transition } from "@/lib/kernel";
import { KernelError } from "@/lib/kernel/types";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { EFFECTIVE_QUANTITY, NOT_RESERVED, productObjectIds } from "@/lib/inventory/stockQuantity";
import {
  DEFAULT_WAREHOUSE_NAME,
  mergeWarehouseStockRows,
  normalizeWarehouseName,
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

    const kernelRows = (await isKernelModuleEnabled(tenantId, "inventory")) ? await kernelStockByWarehouse(tenantId) : null;

    // Aggregate stock by product
    const stockLevels = kernelRows ? [] : await Stock.aggregate([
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

    for (const r of kernelRows ?? []) stockMap[r._id.product] = (stockMap[r._id.product] ?? 0) + r.quantity;

    // Aggregate warehouse breakdown + catalog products for consistent Stock Tracking & Analytics
    const InventoryItem = (await import("@/models/inventory/InventoryItem")).default;
    const [items, products, stockByWarehouse] = await Promise.all([
      InventoryItem.find({ tenantId }).lean(),
      Product.find({ tenantId }).lean(),
      kernelRows ?? Stock.aggregate([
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
    // On the new engine the value is what the stock cost, as the ledger carries it, not quantity x standard price.
    const costOf = new Map((kernelRows ?? []).map((r) => [`${r._id.product}:${normalizeWarehouseName(r._id.warehouse)}`, r.valueMinor / 100]));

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
          const cost = costOf.get(`${pid}:${wr.warehouse}`);
          catalogItems.push({
            _id: `${pid}:${wr.warehouse}`,
            productId: pid,
            itemCode,
            name: prod.header?.name || "Unnamed Product",
            category,
            quantity: qty,
            warehouse: wr.warehouse,
            unitCost: cost !== undefined && qty > 0 ? Math.round((cost / qty) * 100) / 100 : unitCost,
            totalValue: cost ?? (qty === 0 ? 0 : qty * unitCost),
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

/** A manual count on the new engine is an adjustment transfer, so stock, its cost and the ledger move together. */
async function postStockCount(
  tenantId: string,
  user: { id: string; role?: string; name?: string | null },
  input: { productId: string; quantity: number; warehouseId?: string; notes?: string },
) {
  const { productId, quantity } = input;
  if (!Number.isFinite(quantity) || quantity === 0) throw new KernelError("VALIDATION_ERROR", "Enter a quantity other than zero.");
  const actor = { kind: "user" as const, id: String(user.id), role: user.role, name: user.name ?? undefined };
  const onHand = (await kernelOnHand(tenantId, productObjectIds([productId]))).get(String(productId)) ?? 0;
  const valueMinor = (await kernelStockByWarehouse(tenantId)).filter((r) => r._id.product === String(productId)).reduce((t, r) => t + r.valueMinor, 0);
  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const { byKind } = await ensureDefaultLocations(tenantId, input.warehouseId, actor.id, session);
    const line = {
      itemId: productId,
      qtyDemand: Math.abs(quantity),
      qtyDone: Math.abs(quantity),
      // Found stock comes in at the average cost of what is there; with none there, at the product's standard cost.
      ...(quantity > 0 && onHand > 0 ? { unitCostMinor: Math.round(valueMinor / onHand) } : {}),
      ...(quantity < 0 ? { fromLocationId: byKind.internal._id, toLocationId: byKind.adjustment._id } : {}),
    };
    const { doc } = await createDocument({
      tenantId,
      docType: "inventory.transfer",
      data: { operation: "adjustment", ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}), source: { number: ["Manual count", input.notes].filter(Boolean).join(": ") }, lines: [line] },
      actor,
      session: session ?? undefined,
    });
    const done = await transition({ tenantId, docType: "inventory.transfer", docId: String(doc._id), action: "validate", actor, idempotencyKey: `stock-count:${doc._id}`, session: session ?? undefined });
    return done.doc;
  });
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
    let warehouseId: string | undefined;
    if (warehouse) {
      const wh = await Warehouse.findOne({
        tenantId,
        $or: [
          { name: warehouse },
          { warehouseCode: warehouse },
          ...(mongoose.isValidObjectId(warehouse) ? [{ _id: warehouse }] : []),
        ],
      }).select("name").lean<{ _id: unknown; name?: string }>();
      if (!wh) {
        return NextResponse.json(
          { error: `Warehouse "${warehouse}" was not found in your workspace` },
          { status: 400 },
        );
      }
      warehouseName = wh.name;
      warehouseId = String(wh._id);
    }

    const guard = await checkNegativeStockGuard(tenantId, productId, Number(quantity));
    if (guard.ok === false) {
      return NextResponse.json({ error: guard.message }, { status: 400 });
    }

    if (await isKernelModuleEnabled(tenantId, "inventory")) {
      const doc = await postStockCount(tenantId, session.user, { productId, quantity: Number(quantity), warehouseId, notes });
      return NextResponse.json(doc, { status: 201 });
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
    if (error instanceof KernelError) return NextResponse.json(error.toBody(), { status: error.status });
    console.error("Error creating stock entry:", error);
    return NextResponse.json(
      { error: error.message || "Internal Server Error" },
      { status: 500 },
    );
  }
}
