import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { lookupGstinCached } from "@/lib/country-packs/gsp";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-02 (CM03 pp. 5, 33): GET /api/v2/masters/gstin/:gstin — country-pack GSP GSTIN lookup with 24h cache.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ gstin: string }> },
) {
  try {
    const { gstin } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const forceRefresh = req.nextUrl.searchParams.get("refresh") === "1";
    const result = await lookupGstinCached(ctx.tenantId, gstin, { forceRefresh });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

