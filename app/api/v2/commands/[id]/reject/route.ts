import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { rejectCommandRun } from "@/lib/commands/execute";
import { commandErrorResponse } from "@/lib/commands/http";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";

export const POST = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    await connectDB();
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const run = await rejectCommandRun({
      runId: id,
      tenantId: ctx.tenantId,
      actor: {
        id: ctx.userId,
        role: ctx.role,
        permissions: Array.isArray(ctx.permissions) ? ctx.permissions.map(String) : [],
        enabledModules: await resolveEnabledCommandModules(ctx.tenantId),
      },
      reason: typeof body?.reason === "string" ? body.reason : undefined,
    });
    return NextResponse.json({ success: true, run });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

