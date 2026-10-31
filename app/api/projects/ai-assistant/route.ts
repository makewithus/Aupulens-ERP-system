import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const tenantGuard = requireTenantId(session);
    if (tenantGuard) return tenantGuard;
    const tenantId = (session.user as any).tenantId;

    if (process.env.AI_BRAIN_ENABLED !== "true") {
      return NextResponse.json({ error: "AI Assistant is currently disabled." }, { status: 403 });
    }

    const body = await req.json();
    const { text, conversationId, requestId } = body;
    if (!text || typeof text !== "string") {
      return NextResponse.json({ error: "Message text is required" }, { status: 400 });
    }

    const result = await tryErpAssistant({
      tenantId,
      userId: (session.user as any).id,
      role: (session.user as any).role || "project",
      module: "projects",
      conversationId: conversationId || `projects-${Date.now()}`,
      requestId: requestId || `req-${Date.now()}`,
      text,
      brainOnly: true,
    });

    if (!result) {
      return NextResponse.json({ error: "AI Brain is not available for this workspace." }, { status: 403 });
    }

    return NextResponse.json(result);
  } catch (error: any) {
    return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
  }
}
