import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import { isDemoMode, DEMO_TENANT_ID } from "@/lib/demo/config";
import { getDemoFinanceOverview } from "@/lib/demo/financeDemoQueries";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import mongoose from "mongoose";

export async function GET(req: NextRequest) {
  if (!isDemoMode()) {
    return NextResponse.json({ error: "Not available outside demo mode" }, { status: 404 });
  }

  const session = await auth();
  const tenantId = (session?.user as any)?.tenantId || DEMO_TENANT_ID;
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await connectDB();

    const { searchParams } = new URL(req.url);
    const drillAccountId = searchParams.get("drillAccountId");
    if (drillAccountId && mongoose.isValidObjectId(drillAccountId)) {
      const accountObjectId = new mongoose.Types.ObjectId(drillAccountId);
      const journals = await JournalEntry.find({
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        "lineIds.accountId": accountObjectId,
      })
        .sort({ "header.date": -1 })
        .limit(25)
        .lean();

      const entries = journals.map((j: any) => {
        const matchedLines = (j.lineIds || []).filter(
          (l: any) => String(l.accountId) === drillAccountId,
        );
        const debit = matchedLines.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
        const credit = matchedLines.reduce((s: number, l: any) => s + Number(l.credit || 0), 0);
        return {
          id: String(j._id),
          name: j.header?.name || "",
          date: j.header?.date ? new Date(j.header.date).toISOString().slice(0, 10) : "",
          ref: j.header?.ref || "",
          memo: matchedLines[0]?.label || "",
          debit: Math.round(debit * 100) / 100,
          credit: Math.round(credit * 100) / 100,
        };
      });

      return NextResponse.json({ entries });
    }

    const overview = await getDemoFinanceOverview(tenantId);
    return NextResponse.json(overview);
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Failed to load demo data" }, { status: 500 });
  }
}

