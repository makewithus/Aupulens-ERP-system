import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Connection from "@/models/shared/Connection";
import { setMode } from "@/lib/integrations/connectionService";

// POST /api/integrations/connections/[id]/toggle — the kill switch: pause (keeps receiving and storing
// webhooks, never posts) or resume to the mode it was paused from.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  if (!mongoose.isValidObjectId(id)) return NextResponse.json({ success: false }, { status: 404 });

  await dbConnect();
  const conn = await Connection.findOne({ _id: id, tenantId: session.user.tenantId });
  if (!conn) return NextResponse.json({ success: false }, { status: 404 });

  setMode(conn, conn.mode === "paused" ? conn.resumeMode : "paused");
  try {
    await conn.save();
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError) return NextResponse.json({ success: false, message: error.message, code: "LIVE_NEEDS_ACCOUNTS" }, { status: 422 });
    throw error;
  }
  return NextResponse.json({ success: true, data: { enabled: conn.mode !== "paused", mode: conn.mode } });
}
