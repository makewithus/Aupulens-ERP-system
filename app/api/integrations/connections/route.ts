import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Connection from "@/models/shared/Connection";
import { getConnector } from "@/lib/integrations/registry";
import { getConnectConnector } from "@/lib/connect/connectors";
import { applyConnectionChanges, ConnectionChangeError, newWebhookToken, removeCredentials, storeCredentials, toClientView } from "@/lib/integrations/connectionService";

function baseUrlOf(req: NextRequest): string {
  const proto = req.headers.get("x-forwarded-proto") || "http";
  const host = req.headers.get("host") || "localhost:3000";
  return `${proto}://${host}`;
}

// GET /api/integrations/connections — this tenant's configured connections.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  await dbConnect();
  const conns = await Connection.find({ tenantId: session.user.tenantId }).sort({ createdAt: -1 });
  return NextResponse.json({ success: true, data: conns.map((c) => toClientView(c, baseUrlOf(req))) });
}

// POST /api/integrations/connections — create a connection (mode test) for a connector; secrets go to the vault.
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId || !session.user.id) return NextResponse.json({ success: false }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const connector = getConnector(body.connectorId);
  if (!connector) return NextResponse.json({ success: false, message: "Unknown connector." }, { status: 400 });
  const name = (typeof body.name === "string" && body.name.trim()) || connector.name;
  const tenantId = session.user.tenantId;

  await dbConnect();
  const externalAccountId = typeof body.externalAccountId === "string" ? body.externalAccountId.trim().slice(0, 120) : "";
  const conn = new Connection({
    tenantId, entityId: tenantId, connectorId: connector.id, connectorVersion: getConnectConnector(connector.id)?.manifest.version ?? "0.0.0",
    externalAccountId, name, mode: "test", webhookToken: newWebhookToken(), createdBy: session.user.id,
  });
  try {
    // INT-11 wizard: accounts and cutover in the same call; a new connection always starts in test (§64.11).
    await applyConnectionChanges(conn, { settings: body.settings, cutoverAt: body.cutoverAt });
    await storeCredentials(conn, (body.credentials || {}) as Record<string, unknown>);
    await conn.save();
  } catch (error) {
    await removeCredentials(conn).catch(() => {});
    if ((error as { code?: number }).code === 11000) {
      return NextResponse.json({ success: false, message: "This workspace already has a connection for that connector and account; give the provider account id to add another." }, { status: 409 });
    }
    if (error instanceof ConnectionChangeError) return NextResponse.json({ success: false, message: error.message, code: error.code }, { status: error.status });
    throw error;
  }
  return NextResponse.json({ success: true, data: toClientView(conn, baseUrlOf(req)) });
}
