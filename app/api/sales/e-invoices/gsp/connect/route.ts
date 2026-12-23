import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import EinvoiceGspCredential from "@/models/sales/EinvoiceGspCredential";
import GspConfig from "@/models/sales/GspConfig";
import { encrypt } from "@/lib/crypto";
import { getGspService, GSP_NOT_CONNECTED_MESSAGE, isGspAvailable } from "@/lib/einvoice/gspService";
import { GSP_CONNECTION_STATUS } from "@/lib/constants/statuses";

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const body = await request.json();
    const username = (body.username || "").trim();
    const password = body.password || "";

    if (!username) {
      return NextResponse.json({ success: false, message: "GSP Username is required" }, { status: 400 });
    }
    if (!password) {
      return NextResponse.json({ success: false, message: "GSP Password is required" }, { status: 400 });
    }

    // Nothing can check these credentials, so nothing is stored.
    if (!isGspAvailable()) {
      return NextResponse.json({ success: false, code: "GSP_NOT_CONNECTED", message: GSP_NOT_CONNECTED_MESSAGE }, { status: 422 });
    }
    const config = await GspConfig.findOne({ tenantId, enabled: { $ne: false } }).select("provider").lean();
    if (!config?.provider) {
      return NextResponse.json({ success: false, code: "GSP_NOT_CONNECTED", message: "No GSP is set up for this company." }, { status: 422 });
    }
    const provider = config.provider;

    const validation = await getGspService().validateCredentials({ provider, username, password });
    if (!validation.ok) {
      await EinvoiceGspCredential.findOneAndUpdate(
        { tenantId },
        {
          tenantId,
          provider,
          username,
          encryptedPassword: encrypt(password),
          status: GSP_CONNECTION_STATUS.FAILED,
          lastError: validation.error,
          createdBy: session.user.id,
        },
        { upsert: true, new: true },
      );
      return NextResponse.json(
        { success: false, message: validation.error || "GSP credentials could not be verified" },
        { status: 422 },
      );
    }

    const credential = await EinvoiceGspCredential.findOneAndUpdate(
      { tenantId },
      {
        tenantId,
        provider,
        username,
        encryptedPassword: encrypt(password),
        status: GSP_CONNECTION_STATUS.CONNECTED,
        connectedAt: new Date(),
        lastError: undefined,
        createdBy: session.user.id,
      },
      { upsert: true, new: true },
    ).select("provider username status connectedAt");

    return NextResponse.json({ success: true, data: credential });
  } catch (error: any) {
    console.error("GSP connect POST error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
