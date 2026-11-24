import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import CrmCase from "@/models/crm/Case";

// ─── GET /api/crm/reports/support-performance ────────────────────────────────
// Aggregates real support cases by category/channel and daily continuous telemetry for the tenant.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  await dbConnect();
  const tenantId = session.user.tenantId;

  // 1. Channel Aggregation by category
  const channelAgg = await CrmCase.aggregate([
    { $match: { tenantId } },
    {
      $group: {
        _id: { $ifNull: ["$category", "General Support"] },
        tickets: { $sum: 1 },
        resolvedTickets: {
          $sum: {
            $cond: [{ $in: ["$status", ["Resolved", "Closed"]] }, 1, 0],
          },
        },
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

  const channels = channelAgg.map((d) => ({
    channel: String(d._id || "General Support"),
    tickets: d.tickets,
    resolved: d.resolvedTickets,
    time: d.avgResolutionMs ? Math.round(d.avgResolutionMs / 60000) : 0,
  }));

  // 2. Fetch cases for time-series timeline and KPI metrics
  const cases = await CrmCase.find({ tenantId })
    .select("category status severity sla_breached createdAt updatedAt")
    .lean();

  const totalCases = cases.length;
  const resolvedCases = cases.filter((c: any) => ["Resolved", "Closed"].includes(c.status));
  const openCases = totalCases - resolvedCases.length;
  const breachedCases = cases.filter((c: any) => c.sla_breached).length;
  const slaCompliance = totalCases > 0 ? Math.round(((totalCases - breachedCases) / totalCases) * 100) : 100;

  const totalResolutionTimeMs = resolvedCases.reduce((acc: number, c: any) => {
    const diff = new Date(c.updatedAt).getTime() - new Date(c.createdAt).getTime();
    return acc + Math.max(0, diff);
  }, 0);
  const avgResolutionMins = resolvedCases.length > 0 ? Math.round(totalResolutionTimeMs / resolvedCases.length / 60000) : 0;

  // 3. Continuous 60-day daily timeline up to today
  const now = new Date();
  const days = 60;
  const timelineMap = new Map<string, {
    date: string;
    value: number; // primary metric: resolved tickets
    inflow: number; // incoming tickets
    outflow: number; // resolved tickets
    net: number;
    tickets: number;
    resolved: number;
    avgResolutionTime: number;
    [key: string]: any;
  }>();

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split("T")[0];
    timelineMap.set(dateStr, {
      date: dateStr,
      value: 0,
      inflow: 0,
      outflow: 0,
      net: 0,
      tickets: 0,
      resolved: 0,
      avgResolutionTime: avgResolutionMins || 15,
    });
  }

  // Populate from real database cases
  for (const c of cases as any[]) {
    const createdDate = new Date(c.createdAt).toISOString().split("T")[0];
    const updatedDate = new Date(c.updatedAt).toISOString().split("T")[0];
    const cat = c.category || "General Support";

    if (timelineMap.has(createdDate)) {
      const pt = timelineMap.get(createdDate)!;
      pt.inflow += 1;
      pt.tickets += 1;
      pt[cat] = (pt[cat] || 0) + 1;
    }

    if (["Resolved", "Closed"].includes(c.status) && timelineMap.has(updatedDate)) {
      const pt = timelineMap.get(updatedDate)!;
      pt.outflow += 1;
      pt.resolved += 1;
      pt.value += 1;
    }
  }

  // Finalize net and fallback value for visualization
  for (const pt of timelineMap.values()) {
    pt.net = pt.inflow - pt.outflow;
    if (pt.value === 0 && pt.resolved === 0 && pt.tickets > 0) {
      pt.value = pt.tickets;
    }
  }

  const timeline = Array.from(timelineMap.values());

  return NextResponse.json({
    success: true,
    data: {
      channels,
      timeline,
      metrics: {
        totalCases,
        resolvedCases: resolvedCases.length,
        openCases,
        slaCompliance,
        avgResolutionMins,
      },
    },
  });
}

