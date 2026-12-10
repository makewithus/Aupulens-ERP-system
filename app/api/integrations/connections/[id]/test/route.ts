import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Connection from "@/models/shared/Connection";
import { testConnection } from "@/lib/integrations/connectionService";

// POST /api/integrations/connections/[id]/test — run the reachability probe.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  if (!mongoose.isValidObjectId(id)) return NextResponse.json({ success: false }, { status: 404 });

  await dbConnect();
  const conn = await Connection.findOne({ _id: id, tenantId: session.user.tenantId });
  if (!conn) return NextResponse.json({ success: false }, { status: 404 });

  const result = await testConnection(conn);
  return NextResponse.json({ success: true, data: { ok: result.ok, message: result.message, status: conn.status } });
}
