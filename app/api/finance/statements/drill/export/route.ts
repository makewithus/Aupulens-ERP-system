import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { drillErrorResponse, drillTenant } from "@/lib/accounting/statements/drillHttp";
import { exportDrillLevel } from "@/lib/accounting/statements/drillExport";
import { XLSX_MIME } from "@/lib/export/styledWorkbook";

/**
 * ACC-14 (§66.5 "every level exports to xlsx"): GET /api/finance/statements/drill/export?
 *   level=accounts&cellKey=…            L1
 *   level=lines&cellKey=…&accountId=…   L2, up to 10,000 lines per file (D15.2)
 *   level=journal&journalId=…           L3
 */
export async function GET(req: NextRequest) {
  try {
    const tenantId = await drillTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    await connectDB();
    const { file, filename } = await exportDrillLevel(tenantId, new URL(req.url).searchParams);
    return new NextResponse(file as BodyInit, { headers: { "Content-Type": XLSX_MIME, "Content-Disposition": `attachment; filename="${filename}"` } });
  } catch (error) {
    return drillErrorResponse(error, "Drill export");
  }
}
