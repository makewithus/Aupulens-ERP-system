import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import EinvoiceGspCredential from "@/models/sales/EinvoiceGspCredential";
import GspConfig from "@/models/sales/GspConfig";
import { isGspAvailable } from "@/lib/einvoice/gspService";
import { GSP_CONNECTION_STATUS } from "@/lib/constants/statuses";

export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const available = isGspAvailable();
    const [credential, config] = await Promise.all([
      // Older builds marked any username and password "connected"; without a GSP client that is not a connection.
      available ? EinvoiceGspCredential.findOne({ tenantId }).select("provider username status connectedAt lastError").lean() : null,
      GspConfig.findOne({ tenantId, enabled: { $ne: false } }).select("provider").lean(),
    ]);

    return NextResponse.json({
      success: true,
      data: { ...(credential ?? { status: GSP_CONNECTION_STATUS.NOT_CONNECTED }), gspProvider: available ? config?.provider ?? null : null },
    });
  } catch (error: any) {
    console.error("GSP status GET error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
