import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { itemLabels } from "@/lib/inventory/itemLabels";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import Inspection from "@/models/manufacturing/Inspection";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";

/** NAV-04 Quality: the latest 200 inspections, with the order number and item name. */
export const GET = withApiRoute(
  { roles: ["admin", "manufacturing", "inventory", "manager", "accountant", "auditor"] },
  async (_req, ctx) => {
    await connectDB();
    const rows = await Inspection.find({ tenantId: ctx.tenantId }).sort({ createdAt: -1 }).limit(200).lean<any[]>();
    const [orders, items] = await Promise.all([
      ManufacturingOrder.find({ tenantId: ctx.tenantId, _id: { $in: rows.map((r) => r.docId) } }).select("number header.name").lean<any[]>(),
      itemLabels(ctx.tenantId, rows.map((r) => r.itemId)),
    ]);
    const orderNo = new Map(orders.map((o) => [String(o._id), o.number || o.header?.name]));
    return NextResponse.json({
      success: true,
      items: rows.map((r) => ({
        _id: String(r._id),
        documentNumber: orderNo.get(String(r.docId)) ?? null,
        itemName: items.get(String(r.itemId)) ?? null,
        checks: r.checklist.length,
        failedChecks: r.checklist.filter((c: { passed: boolean }) => !c.passed).length,
        result: r.overallResult,
        inspectedAt: r.inspectedAt ?? r.createdAt,
      })),
    });
  },
);
