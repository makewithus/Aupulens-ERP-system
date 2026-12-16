import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { queryAuditEvents } from "@/lib/compliance/audit";

/** §69.5: GET /api/audit-events?entityType=&entityId=&action=&actorId=&limit= */
export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "finance", "auditor"] },
  async (req, ctx) => {
    await connectDB();
    const q = new URL(req.url).searchParams;
    const fromRaw = q.get("from");
    const toRaw = q.get("to");
    const events = await queryAuditEvents(ctx.tenantId, {
      entityType: q.get("entityType") || undefined,
      entityId: q.get("entityId") || undefined,
      action: q.get("action") || undefined,
      actorId: q.get("actorId") || undefined,
      from: fromRaw ? new Date(fromRaw) : undefined,
      to: toRaw ? new Date(toRaw) : undefined,
      limit: q.get("limit") ? Number(q.get("limit")) : undefined,
    });
    return NextResponse.json({ events, count: events.length });
  },
);

