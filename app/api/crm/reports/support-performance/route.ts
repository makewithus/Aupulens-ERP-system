import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import CrmCase from "@/models/crm/Case";

// ─── GET /api/crm/reports/support-performance ────────────────────────────────
// Aggregates real support cases by category/channel for the tenant.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  await dbConnect();
  const tenantId = session.user.tenantId;

  const data = await CrmCase.aggregate([
    { $match: { tenantId } },
    {
      $group: {
        _id: { $ifNull: ["$category", "General Support"] },
        tickets: { $sum: 1 },
        avgResolutionMs: {
          $avg: {
            $cond: [
              { $in: ["$status", ["Resolved", "Closed"]] },
              { $subtract: ["$updatedAt", "$createdAt"] },
              null,
            ],
          },
        },
      },
    },
    { $sort: { tickets: -1 } },
  ]);

  const items = data.map((d) => ({
    channel: d._id,
    tickets: d.tickets,
    time: d.avgResolutionMs ? Math.round(d.avgResolutionMs / 60000) : 0,
  }));

  return NextResponse.json({
    success: true,
    data: items,
  });
}

