import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { auditEventsToCsv, queryAuditEvents } from "@/lib/compliance/audit";

/** §69.5 (CMP-18): GET /api/audit-events/export?format=csv|json (default 90 days CSV). */
export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "finance", "auditor"] },
  async (req, ctx) => {
    await connectDB();
    const q = new URL(req.url).searchParams;
    const format = q.get("format") === "json" ? "json" : "csv";
    const defaultFrom = new Date(Date.now() - 90 * 86_400_000);
    const from = q.get("from") ? new Date(q.get("from")!) : defaultFrom;
    const to = q.get("to") ? new Date(q.get("to")!) : undefined;

    const events = await queryAuditEvents(ctx.tenantId, {
      entityType: q.get("entityType") || undefined,
      entityId: q.get("entityId") || undefined,
      from,
      to,
      limit: 500,
    });

    if (format === "json") {
      return NextResponse.json({ events, exportedAt: new Date().toISOString() });
    }

    const csv = auditEventsToCsv(events);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="audit-events-${ctx.tenantId}.csv"`,
      },
    });
  },
);

