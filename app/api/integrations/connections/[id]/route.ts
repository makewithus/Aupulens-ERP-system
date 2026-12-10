import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Connection from "@/models/shared/Connection";
import IntegrationEvent from "@/models/shared/IntegrationEvent";
import { applyConnectionChanges, ConnectionChangeError, removeCredentials, storeCredentials, toClientView } from "@/lib/integrations/connectionService";

function baseUrlOf(req: NextRequest): string {
  const proto = req.headers.get("x-forwarded-proto") || "http";
  const host = req.headers.get("host") || "localhost:3000";
  return `${proto}://${host}`;
}

async function load(id: string) {
  const session = await auth();
  if (!session?.user?.tenantId) return { error: NextResponse.json({ success: false }, { status: 401 }) };
  if (!mongoose.isValidObjectId(id)) return { error: NextResponse.json({ success: false }, { status: 404 }) };
  await dbConnect();
  const conn = await Connection.findOne({ _id: id, tenantId: session.user.tenantId });
  return conn ? { conn } : { error: NextResponse.json({ success: false }, { status: 404 }) };
}

export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const r = await load((await props.params).id);
  if (r.error) return r.error;
  return NextResponse.json({ success: true, data: toClientView(r.conn!, baseUrlOf(req)) });
}

// PATCH — name, credentials (blank keeps the stored secret), settings (account ids), cutoverAt and mode.
// Live needs the clearing, fee and bank accounts (AC-INT-05b).
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const r = await load((await props.params).id);
  if (r.error) return r.error;
  const conn = r.conn!;
  const body = await req.json().catch(() => ({}));
  try {
    await applyConnectionChanges(conn, body);
    if (body.credentials && typeof body.credentials === "object") await storeCredentials(conn, body.credentials as Record<string, unknown>);
    await conn.save();
  } catch (error) {
    if (error instanceof ConnectionChangeError) return NextResponse.json({ success: false, message: error.message, code: error.code }, { status: error.status });
    if (error instanceof mongoose.Error.ValidationError) return NextResponse.json({ success: false, message: error.message, code: "INVALID_CONNECTION" }, { status: 422 });
    throw error;
  }
  return NextResponse.json({ success: true, data: toClientView(conn, baseUrlOf(req)) });
}

// DELETE — remove the connection, its vault secrets and its event history (raw events are kept: immutable).
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const r = await load((await props.params).id);
  if (r.error) return r.error;
  const conn = r.conn!;
  await removeCredentials(conn);
  await IntegrationEvent.deleteMany({ tenantId: conn.tenantId, integrationId: conn._id });
  await conn.deleteOne();
  return NextResponse.json({ success: true });
}
