import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { CountryPackError, getRates } from "@/lib/country-packs";

/**
 * LOC-02: GET /api/v1/entities/:id/rates?table=gst_rates&asOf=YYYY-MM-DD[&key=]
 * The entity's pack rates in force on `asOf` (default today, IST). Read-only.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;

    const tenantId = (session.user as { tenantId: string }).tenantId;
    const { id } = await params;
    const search = req.nextUrl.searchParams;
    const table = search.get("table");
    if (!table) return NextResponse.json({ error: "table is required", code: "TABLE_REQUIRED" }, { status: 400 });

    await connectDB();
    const data = await getRates({
      tenantId,
      entityId: id,
      table,
      asOf: search.get("asOf") ?? undefined,
      key: search.get("key") ?? undefined,
    });
    return NextResponse.json({ success: true, data });
  } catch (error) {
    if (error instanceof CountryPackError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error("[GET /api/v1/entities/[id]/rates]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
