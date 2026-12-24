import { NextResponse } from "next/server";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AiSchedule, { AI_SCHEDULE_STATUS } from "@/models/ai/AiSchedule";
import { appendAudit } from "@/lib/audit/chain";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { runSchedule, SELF_POSTING_SCHEDULES } from "@/lib/accounting/scheduledEntries";

/** Approves a prepaid or depreciation schedule once: what is already due posts now, the rest on its day. */
export const POST = withApiRoute<{ id: string }>({ roles: ["admin", "master-admin", "finance", "accountant"] }, async (_req, ctx, { params }) => {
  const { id } = await params;
  await connectDB();
  if (!mongoose.isValidObjectId(id)) return NextResponse.json({ error: "Schedule not found." }, { status: 404 });
  const schedule = await AiSchedule.findOne({ _id: id, tenantId: ctx.tenantId }, "scheduleType status").lean();
  if (!schedule) return NextResponse.json({ error: "Schedule not found." }, { status: 404 });
  if (!SELF_POSTING_SCHEDULES.includes(schedule.scheduleType)) {
    return NextResponse.json({ error: "Only prepaid and depreciation schedules post on their own.", code: "SCHEDULE_NOT_SELF_POSTING" }, { status: 422 });
  }
  const approved = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const doc = await AiSchedule.findOneAndUpdate(
      { _id: id, tenantId: ctx.tenantId, approvedBy: null, status: { $in: [AI_SCHEDULE_STATUS.DRAFT, AI_SCHEDULE_STATUS.APPROVED] } },
      { $set: { status: AI_SCHEDULE_STATUS.APPROVED, approvedBy: ctx.userId, approvedAt: new Date() } },
      { new: true, session },
    );
    if (doc) {
      await appendAudit({
        tenantId: ctx.tenantId, objectType: "finance.schedule", objectId: id, action: "approve", actor: { kind: "user", id: ctx.userId },
        fromState: schedule.status, toState: AI_SCHEDULE_STATUS.APPROVED, session,
      });
    }
    return doc;
  });
  if (!approved) return NextResponse.json({ error: "This schedule is already approved, paused or finished.", code: "SCHEDULE_ALREADY_APPROVED" }, { status: 409 });
  return NextResponse.json({ success: true, ...(await runSchedule(ctx.tenantId, id)) });
});
