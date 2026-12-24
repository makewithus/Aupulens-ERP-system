import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { itemLabels } from "@/lib/inventory/itemLabels";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import AiInventoryCount from "@/models/ai/AiInventoryCount";

/** NAV-04 Counts: the latest 200 physical stock counts, with the item name. */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "warehouse", "finance", "accountant", "auditor"] },
  async (_req, ctx) => {
    await connectDB();
    const rows = await AiInventoryCount.find({ tenantId: ctx.tenantId }).sort({ countedAt: -1 }).limit(200).lean<any[]>();
    const items = await itemLabels(ctx.tenantId, rows.map((r) => r.productId));
    return NextResponse.json({
      success: true,
      items: rows.map((r) => ({
        _id: String(r._id),
        itemName: items.get(String(r.productId)) ?? null,
        warehouse: r.warehouse ?? null,
        countedQty: r.countedQty,
        countedAt: r.countedAt,
        note: r.note ?? null,
      })),
    });
  },
);
