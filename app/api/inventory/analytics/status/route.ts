import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import InventoryOrder from "@/models/inventory/InventoryOrder";
import Batch from "@/models/inventory/Batch";

/**
 * CH-09: order and batch counts by status for Inventory analytics, aggregated on the server over every record
 * (the page used to count the first page of the paged order and batch lists).
 */
export async function GET() {
  try {
    const session = await auth();
    if (!session?.user || (session.user.role !== "admin" && session.user.role !== "inventory")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const guard = requireTenantId(session);
    if (guard) return guard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();
    const byStatus = [{ $group: { _id: { $ifNull: ["$status", "unknown"] }, count: { $sum: 1 } } }, { $sort: { _id: 1 as const } }];
    const [orders, batches] = await Promise.all([
      InventoryOrder.aggregate([{ $match: { tenantId } }, ...byStatus]),
      Batch.aggregate([{ $match: { tenantId } }, ...byStatus]),
    ]);
    const shape = (r: Array<{ _id: string; count: number }>) => r.map((x) => ({ status: x._id, count: x.count }));
    return NextResponse.json({ orders: shape(orders), batches: shape(batches) });
  } catch (error) {
    console.error("Inventory status counts error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
