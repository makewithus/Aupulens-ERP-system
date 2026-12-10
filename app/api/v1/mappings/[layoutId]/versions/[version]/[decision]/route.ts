import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { decideMappingVersion } from "@/lib/accounting/statements/mappingVersions";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

const DECISIONS = { approve: "approved", reject: "rejected" } as const;

/** POST /api/v1/mappings/:layoutId/versions/:version/(approve|reject): a different finance/admin user decides (CP-P5). */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ layoutId: string; version: string; decision: string }> }) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const { layoutId, version, decision } = await params;
    const status = DECISIONS[decision as keyof typeof DECISIONS];
    if (!status) return NextResponse.json({ error: "Use approve or reject." }, { status: 404 });
    if (!/^\d+$/.test(version)) return NextResponse.json({ error: "version must be a number." }, { status: 400 });
    await connectDB();
    const data = await decideMappingVersion({ tenantId: user.tenantId, layoutId, version: Number(version), userId: user.userId, decision: status });
    return NextResponse.json({ success: true, data });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/mappings/[layoutId]/versions/[version]/[decision]");
  }
}
