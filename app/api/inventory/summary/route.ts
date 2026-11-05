import { NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { inventoryMetrics } from "@/lib/inventory/summaryMetrics";
import StockTransfer from "@/models/inventory/StockTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

export async function GET() {
  try {
    const session = await auth();
    if (
      !session ||
      (session.user?.role !== "inventory" && session.user?.role !== "admin")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // These 6 reads are independent of each other, so run them concurrently
    // instead of as a sequential waterfall.
    const [metrics, receiptsToProcess, deliveriesToProcess, manufacturingToProcess] =
      await Promise.all([
        inventoryMetrics(tenantId),

        // 3. Operational Counts
        StockTransfer.countDocuments({
          tenantId,
          "header.operationType": "incoming",
          status: { $nin: [DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED] },
        }),

        StockTransfer.countDocuments({
          tenantId,
          "header.operationType": "outgoing",
          status: { $nin: [DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED] },
        }),

        ManufacturingOrder.countDocuments({
          tenantId,
          status: { $nin: [DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED] },
        }),
      ]);
    const { productCount: currentItems, totalValue, lowStockCount } = metrics;

    const summary = {
      totalItems: {
        current: currentItems,
        change: 0, // No history tracking yet
      },
      totalValue: {
        current: totalValue,
        change: 0,
      },
      lowStock: {
        current: lowStockCount,
        change: 0,
      },
      operations: {
        receipts: receiptsToProcess,
        deliveries: deliveriesToProcess,
        manufacturing: manufacturingToProcess,
      },
    };

    return NextResponse.json({ summary });
  } catch (error) {
    console.error("Error fetching inventory summary:", error);
    return NextResponse.json(
      { error: "Failed to fetch summary" },
      { status: 500 },
    );
  }
}
