import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { listMappingVersions, proposeMappingChange } from "@/lib/accounting/statements/mappingVersions";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

type Ctx = { params: Promise<{ layoutId: string }> };

/** §62.5.2: GET lists a layout's mapping versions; POST proposes a change { changes: [{ accountId, lineId|null }], reason, effectiveFrom? }. */
export async function GET(_req: NextRequest, { params }: Ctx) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    await connectDB();
    return NextResponse.json({ success: true, data: await listMappingVersions(user.tenantId, (await params).layoutId) });
  } catch (error) {
    return schedule3ErrorResponse(error, "GET /api/v1/mappings/[layoutId]/versions");
  }
}

export async function POST(req: NextRequest, { params }: Ctx) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const body = await req.json().catch(() => ({}));
    await connectDB();
    const result = await proposeMappingChange({
      tenantId: user.tenantId,
      layoutId: (await params).layoutId,
      changes: body?.changes,
      reason: body?.reason,
      effectiveFrom: body?.effectiveFrom,
      userId: user.userId,
    });
    return NextResponse.json({ success: true, data: result }, { status: 201 });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/mappings/[layoutId]/versions");
  }
}
