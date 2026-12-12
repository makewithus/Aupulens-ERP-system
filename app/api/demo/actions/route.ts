import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import BankStatement from "@/models/finance/BankStatement";
import { isDemoMode, DEMO_TENANT_ID } from "@/lib/demo/config";
import { AI_ATTENTION_STATUS } from "@/lib/constants/statuses";

export async function POST(req: NextRequest) {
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
    const body = await req.json();
    const action = String(body.action || "");

    if (action === "approve_payment") {
      const updated = await AiAttentionItem.findOneAndUpdate(
        { tenantId, workflowId: "payment_approval" },
        {
          $set: {
            status: AI_ATTENTION_STATUS.RESOLVED,
            resolvedAt: new Date(),
          },
        },
        { new: true },
      ).lean();

      if (!updated) {
        return NextResponse.json({ error: "Held payment item not found" }, { status: 404 });
      }

      return NextResponse.json({
        success: true,
        action,
        status: updated.status,
        resolvedAt: updated.resolvedAt,
        message: "Payment of ₹4,80,000 to Coimbatore Heat Treaters LLP (VEN-023) approved and released.",
      });
    }

    if (action === "reconcile_matched_batch") {
      const stmt = await BankStatement.findOne({ tenantId });
      if (!stmt) {
        return NextResponse.json({ error: "Bank statement not found" }, { status: 404 });
      }

      let updatedCount = 0;
      let reviewSkipped = 0;
      for (const line of stmt.lineIds as Array<{
        payment_ref?: string;
        amount: number;
        isReconciled?: boolean;
      }>) {
        if (line.isReconciled) continue;
        const isUnknown = Math.abs(line.amount - 23600) < 0.01 && line.amount > 0;
        const isShortReceipt = /SHORT|TDS/i.test(line.payment_ref || "");
        if (isUnknown) continue;
        if (isShortReceipt || (line.amount > 0 && reviewSkipped < 2)) {
          reviewSkipped += 1;
          continue;
        }
        line.isReconciled = true;
        updatedCount += 1;
      }

      if (updatedCount > 0) {
        await stmt.save();
      }

      return NextResponse.json({
        success: true,
        action,
        reconciledCount: updatedCount,
        message: `Reconciled ${updatedCount} high-confidence HDFC bank lines; exceptions held for review.`,
      });
    }

    return NextResponse.json({ error: "Unknown demo action" }, { status: 400 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Demo action failed" }, { status: 500 });
  }
}

