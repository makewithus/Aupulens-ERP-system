import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";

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
  } catch (error) {
    // Same handling as the other assistant routes: known refusals keep their message, raw exceptions never leak.
    const failure = safeErpError(error, "projects-assistant");
    return NextResponse.json(failure.body, { status: failure.status });
  }
}
