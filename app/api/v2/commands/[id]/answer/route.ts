import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { answerCommandRunAndPreview } from "@/lib/commands/service";
import { resolveEnabledCommandModules } from "@/lib/commands/tenantModules";
import { commandErrorResponse } from "@/lib/commands/http";

export const POST = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    await connectDB();
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const enabledModules = await resolveEnabledCommandModules(ctx.tenantId);
    const res = await answerCommandRunAndPreview({
      runId: id,
      tenantId: ctx.tenantId,
      answers: (body?.answers ?? {}) as Record<string, any>,
      actor: {
        id: ctx.userId,
        name: ctx.userName,
        role: ctx.role,
        permissions: Array.isArray(ctx.permissions) ? ctx.permissions.map(String) : [],
        enabledModules,
      },
    });
    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return commandErrorResponse(err);
  }
});

