import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import ReconRun, { RECON_STATUSES, type ReconStatus } from "@/models/shared/ReconRun";

/**
 * GET /api/integrations/recon?connectionId=&status= (INT-08, §64.11): stored reconciliation results (payout closure,
 * bank arrival, provider vs ledger) of the session's workspace, newest first. Admin-only like the rest of Connect.
 */
export async function GET(req: NextRequest) {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const q = req.nextUrl.searchParams;
  const connectionId = q.get("connectionId");
  const status = q.get("status");
  if (connectionId && !mongoose.isValidObjectId(connectionId)) return NextResponse.json({ success: false, code: "INVALID_CONNECTION", message: "connectionId is not an id." }, { status: 400 });
  if (status && !RECON_STATUSES.includes(status as ReconStatus)) return NextResponse.json({ success: false, code: "INVALID_STATUS", message: `status is one of ${RECON_STATUSES.join(", ")}.` }, { status: 400 });

  await dbConnect();
  const filter: Record<string, unknown> = { tenantId };
  if (connectionId) filter.connectionId = connectionId;
  if (status) filter.status = status;
  const runs = await ReconRun.find(filter).sort({ runAt: -1 }).limit(500).lean();
  return NextResponse.json({ success: true, data: runs });
}
