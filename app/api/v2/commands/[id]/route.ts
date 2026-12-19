import { NextResponse } from "next/server";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import CommandRun from "@/models/ai/CommandRun";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertCanUseRun } from "@/lib/commands/registry";
import { ensureLaunchCommandsRegistered } from "@/lib/commands/commands";
import { commandErrorResponse } from "@/lib/commands/http";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";

export const GET = withApiRoute<{ id: string }>({}, async (_req, ctx, { params }) => {
  try {
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) {
      return NextResponse.json({ success: false, error: "Invalid ID", code: "INVALID_RUN_ID" }, { status: 400 });
    }
    await connectDB();
    const run = await CommandRun.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
    if (!run) {
      return NextResponse.json({ success: false, error: "Command run not found", code: "NOT_FOUND" }, { status: 404 });
    }
    ensureLaunchCommandsRegistered();
    assertCanUseRun({ ...ctx, enabledModules: await resolveEnabledCommandModules(ctx.tenantId) }, run);
    return NextResponse.json({ success: true, run });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

