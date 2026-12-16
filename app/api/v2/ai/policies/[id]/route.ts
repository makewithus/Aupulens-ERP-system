import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { updatePolicy } from "@/lib/agents/autonomy";
import { agentErrorResponse } from "@/lib/agents/http";

/**
 * PLT-14 (CM03 p. 19): change an ai_policies row. Admin only; audited; sensitive floors enforced
 * server-side. {id}: `tenant`, `module:<m>`, `<agentId>` or `<agentId>:<docType>:<action>`.
 */
export const PUT = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Body must be an object", code: "BAD_REQUEST" }, { status: 400 });
    }
    const actor = {
      kind: "user" as const,
      id: ctx.userId,
      role: ctx.role,
      ...(ctx.userName ? { name: ctx.userName } : {}),
      permissions: Array.isArray(ctx.permissions) ? ctx.permissions : [],
    };
    const policy = await updatePolicy(ctx.tenantId, decodeURIComponent(id), body, actor);
    return NextResponse.json({ success: true, policy });
  } catch (err) {
    return agentErrorResponse(err);
  }
});
