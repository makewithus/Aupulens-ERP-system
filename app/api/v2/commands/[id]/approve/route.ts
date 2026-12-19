import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { executeApprovedCommandRun } from "@/lib/commands/service";
import { commandErrorResponse } from "@/lib/commands/http";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";

export const POST = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    await connectDB();
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const res = await executeApprovedCommandRun({
      runId: id,
      tenantId: ctx.tenantId,
      approver: {
        id: ctx.userId,
        name: ctx.userName,
        role: ctx.role,
        permissions: Array.isArray(ctx.permissions) ? ctx.permissions.map(String) : [],
        enabledModules: await resolveEnabledCommandModules(ctx.tenantId),
      },
      comment: typeof body?.comment === "string" ? body.comment : undefined,
      edits: body?.edits && typeof body.edits === "object" ? body.edits : undefined,
    });
    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

