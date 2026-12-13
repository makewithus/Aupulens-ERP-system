import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { updatePolicy } from "@/lib/agents/autonomy";
import { agentErrorResponse } from "@/lib/agents/http";

/**
 * PLT-14 (CM03 p. 19): change an ai_policies row. Admin only; audited; sensitive floors enforced
 * server-side. {id}: `tenant`, `module:<m>`, `<agentId>` or `<agentId>:<docType>:<action>`.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Body must be an object", code: "BAD_REQUEST" }, { status: 400 });
    const policy = await updatePolicy(ctx.tenantId, decodeURIComponent(id), body, ctx.actor);
    return NextResponse.json({ success: true, policy });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
