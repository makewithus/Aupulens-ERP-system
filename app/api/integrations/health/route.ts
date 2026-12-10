import { NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { connectionHealth } from "@/lib/connect/connectScreen";

// GET /api/integrations/health (INT-11, §64.9 monitoring): per-connection 24h received/posted, parked and dead
// counts, clearing balance (paise), oldest open payout, last gap fill, token expiry. The screen shows these as is.
export async function GET() {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  await dbConnect();
  return NextResponse.json({ success: true, data: await connectionHealth(tenantId) });
}
