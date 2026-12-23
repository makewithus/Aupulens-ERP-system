import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Stock from "@/models/inventory/Stock";
import { kernelOnHand } from "@/lib/inventory/locations";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { effectiveQuantity, NOT_RESERVED, productObjectIds } from "@/lib/inventory/stockQuantity";

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const searchParams = req.nextUrl.searchParams;
    const productIdsParam = searchParams.get("productIds");

    if (!productIdsParam) {
      return NextResponse.json(
        { error: "productIds required" },
        { status: 400 },
      );
    }

    const productIds = productIdsParam.split(",").filter(Boolean);
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    await connectDB();

    // Calculate stock levels for each product — one batched query for every
    // product instead of a per-product round trip, then group in memory.
    const levels: Record<string, number> = {};
    for (const productId of productIds) levels[productId] = 0;

    if (await isKernelModuleEnabled(tenantId, "inventory")) {
      for (const [id, qty] of await kernelOnHand(tenantId, productObjectIds(productIds))) levels[id] = qty;
      return NextResponse.json({ levels });
    }

    // Scoped to this workspace (C-34): product ids come from the request, so never read another tenant's ledger rows.
    const stockMovements = await Stock.find({
      tenantId,
      product: { $in: productObjectIds(productIds) },
      ...NOT_RESERVED,
    }).lean();

    for (const movement of stockMovements) {
      const productId = String(movement.product);
      if (!(productId in levels)) continue;
      levels[productId] += effectiveQuantity(movement);
    }

    return NextResponse.json({ levels });
  } catch (error: any) {
    console.error("Stock levels error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
