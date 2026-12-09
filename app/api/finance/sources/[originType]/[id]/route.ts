import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getSourceView } from "@/lib/accounting/statements/drill";
import { drillErrorResponse, drillTenant } from "@/lib/accounting/statements/drillHttp";

/** ACC-13 L4 (PRD §66.5): summary of the document a journal came from and the screen that opens it. Payroll gives run totals only. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ originType: string; id: string }> }) {
  try {
    const tenantId = await drillTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const { originType, id } = await params;
    await connectDB();
    return NextResponse.json(await getSourceView(tenantId, originType, id));
  } catch (error) {
    return drillErrorResponse(error, "Source drill");
  }
}
