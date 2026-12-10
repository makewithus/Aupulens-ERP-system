import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { RAW_EVENT_STATUSES, type RawEventStatus } from "@/models/shared/RawEvent";
import { eventsWithJournals } from "@/lib/connect/connectScreen";

// GET /api/integrations/raw-events?connectionId=&status=&limit= (INT-11, §64.11 GET /events): raw events (no
// bodies) with their canonical events and linked journals, newest first. Admin-only like the rest of Connect.
export async function GET(req: NextRequest) {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const q = req.nextUrl.searchParams;
  const connectionId = q.get("connectionId") || undefined;
  const status = q.get("status") || undefined;
  if (connectionId && !mongoose.isValidObjectId(connectionId)) return NextResponse.json({ success: false, code: "INVALID_CONNECTION", message: "connectionId is not an id." }, { status: 400 });
  if (status && !RAW_EVENT_STATUSES.includes(status as RawEventStatus)) return NextResponse.json({ success: false, code: "INVALID_STATUS", message: `status is one of ${RAW_EVENT_STATUSES.join(", ")}.` }, { status: 400 });
  await dbConnect();
  const data = await eventsWithJournals(tenantId, { connectionId, status: status as RawEventStatus | undefined, limit: Number(q.get("limit")) || 50 });
  return NextResponse.json({ success: true, data });
}
