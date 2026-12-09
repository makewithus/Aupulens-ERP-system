import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { DrillError, drillCell, type DrillGroupBy, type DrillLevel } from "./drill";

/** Session tenant for the ACC-13 routes; role and module gates come from middleware (/api/finance). */
export async function drillTenant(): Promise<string | NextResponse> {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  return (session.user as any).tenantId as string;
}

export function drillErrorResponse(error: unknown, label: string) {
  if (error instanceof DrillError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  console.error(`${label} Error:`, error);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}

/** Shared by GET /api/finance/statements/:type/cells/:cellKey (ACC-13) and GET /api/finance/statements/drill?cellKey= (§66.5). */
export async function respondDrill(req: NextRequest, cellKey: string | null, type?: string) {
  try {
    const tenantId = await drillTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const q = new URL(req.url).searchParams;
    await connectDB();
    const body = await drillCell(tenantId, cellKey ?? "", type, {
      level: (q.get("level") || "accounts") as DrillLevel,
      accountId: q.get("accountId") ?? undefined,
      groupBy: (q.get("groupBy") || undefined) as DrillGroupBy | undefined,
      cursor: q.get("cursor") ?? undefined,
      limit: q.get("limit") ? Number(q.get("limit")) : undefined,
    });
    return NextResponse.json(body);
  } catch (error) {
    return drillErrorResponse(error, "Statement drill");
  }
}
