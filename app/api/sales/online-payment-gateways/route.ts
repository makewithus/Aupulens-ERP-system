import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import PaymentGateway from "@/models/sales/PaymentGateway";
import { goneToConnect } from "@/lib/connect/retired";

/**
 * INT-14 (PRD §64.12, AC-INT-14a): retired. Gateways are connected in Aupulens Connect (/integrations); this
 * route only lists what a workspace already has (no default rows are seeded any more) and every write is 410.
 */
export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }
    await connectDB();
    const gateways = await PaymentGateway.find({ tenantId: session.user.tenantId }).select("-credentials").sort({ isDefault: -1, createdAt: 1 }).lean();
    return NextResponse.json({ success: true, data: gateways, retired: true, location: "/integrations" });
  } catch (error: unknown) {
    console.error("Online payment gateways GET error:", error);
    return NextResponse.json({ success: false, message: (error as Error).message }, { status: 500 });
  }
}

export const POST = goneToConnect;
export const PUT = goneToConnect;
export const PATCH = goneToConnect;
export const DELETE = goneToConnect;
