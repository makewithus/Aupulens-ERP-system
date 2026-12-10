import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Connection from "@/models/shared/Connection";
import { shadowDiff } from "@/lib/connect/shadowDiff";

/**
 * GET /api/integrations/shadow-diff?connectionId=&from=&to= (INT-09): read-only report comparing a connection's
 * shadow proposals with the posted ledger (same / different / missing per provider object). Admin-only.
 */
export async function GET(req: NextRequest) {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const q = req.nextUrl.searchParams;
  const connectionId = q.get("connectionId") ?? "";
  const from = new Date(q.get("from") ?? "");
  const to = new Date(q.get("to") ?? "");
  if (!mongoose.isValidObjectId(connectionId) || Number.isNaN(+from) || Number.isNaN(+to) || from > to) {
    return NextResponse.json({ success: false, code: "INVALID_SCOPE", message: "Send connectionId with from and to dates." }, { status: 400 });
  }
  await dbConnect();
  if (!(await Connection.exists({ _id: connectionId, tenantId }))) return NextResponse.json({ success: false, code: "NOT_FOUND", message: "Connection not found." }, { status: 404 });
  return NextResponse.json({ success: true, data: await shadowDiff(tenantId, connectionId, from, to) });
}
