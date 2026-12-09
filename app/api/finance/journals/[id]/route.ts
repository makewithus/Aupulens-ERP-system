import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getJournalView } from "@/lib/accounting/statements/drill";
import { drillErrorResponse, drillTenant } from "@/lib/accounting/statements/drillHttp";

/** ACC-13 L3 (PRD §66.5): the whole journal, both sides, status, guard result and rule flags, approvals, link to its source. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const tenantId = await drillTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const { id } = await params;
    await connectDB();
    return NextResponse.json(await getJournalView(tenantId, id));
  } catch (error) {
    return drillErrorResponse(error, "Journal drill");
  }
}
