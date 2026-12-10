import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { replayRawEvent, ReplayError } from "@/lib/connect/worker";

/**
 * POST /api/integrations/raw-events/:id/replay (INT-03, AC-INT-03b): a person puts a dead, failed, parked or
 * ignored raw event back in the worker's queue after fixing the cause. Admin-only like the rest of Connect
 * (middleware RBAC-01); scoped to the session's workspace.
 */
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  if (!mongoose.isValidObjectId(id)) return NextResponse.json({ success: false, code: "RAW_EVENT_NOT_FOUND" }, { status: 404 });
  await dbConnect();
  try {
    const ev = await replayRawEvent(session.user.tenantId, id);
    return NextResponse.json({ success: true, data: { _id: ev._id, status: ev.status, attempts: ev.attempts } });
  } catch (error) {
    if (error instanceof ReplayError) return NextResponse.json({ success: false, code: error.code, message: error.message }, { status: error.status });
    throw error;
  }
}
