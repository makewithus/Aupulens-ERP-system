import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { undoCommandRun } from "@/lib/commands/execute";
import { commandErrorResponse } from "@/lib/commands/http";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";

export const POST = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    await connectDB();
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const res = await undoCommandRun({
      runId: id,
      tenantId: ctx.tenantId,
      actor: {
        id: ctx.userId,
        name: ctx.userName,
        role: ctx.role,
        permissions: Array.isArray(ctx.permissions) ? ctx.permissions.map(String) : [],
        enabledModules: await resolveEnabledCommandModules(ctx.tenantId),
      },
      reason: String(body?.reason ?? "User requested undo"),
    });
    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

