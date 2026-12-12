import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";
import { isBrainEnabled } from "@/lib/ai/brain/catalogue";
import { isDemoMode } from "@/lib/demo/config";
import { buildDemoAssistantHttpResponse } from "@/lib/demo/cannedAi";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const tenantGuard = requireTenantId(session);
    if (tenantGuard) return tenantGuard;
    const tenantId = (session.user as any).tenantId;

    if (isDemoMode()) {
      const body = await req.json();
      const text = typeof body.text === "string" ? body.text : body.message || "";
      return buildDemoAssistantHttpResponse(String(text), {
        stream: Boolean(body.stream),
        conversationId: body.conversationId || randomUUID(),
      });
    }

    // A handled reply (shown as an assistant message by the sidebar), not a crash, when the Brain is off.
    const unavailable = { error: "AI Assistant is currently disabled.", handled: true, message: "The AI assistant isn't enabled for Projects in this workspace yet." };
    // AI Brain: active by default for all workspaces, subject to plan,
    // module entitlements, RBAC, and available AI credit limits.
    //
    // Previous implementation (preserved for future reference):
    // AI Brain availability was controlled by AI_BRAIN_ENABLED:
    // if (process.env.AI_BRAIN_ENABLED !== "true") {
    //   return NextResponse.json(unavailable, { status: 403 });
    // }
    //
    // Current implementation:
    if (!(await isBrainEnabled(tenantId))) {
      return NextResponse.json(unavailable, { status: 403 });
    }

    const body = await req.json();
    // The shared AI sidebar sends `message`; earlier callers send `text`.
    const text = typeof body.text === "string" ? body.text : body.message;
    const { conversationId, requestId } = body;
    if (!text || typeof text !== "string") {
      return NextResponse.json({ error: "Message text is required" }, { status: 400 });
    }

    const result = await tryErpAssistant({
      tenantId,
      userId: (session.user as any).id,
      role: String((session.user as any).role ?? ""), // never a default role: an unknown role gets no module access
      module: "projects",
      conversationId: conversationId || randomUUID(),
      requestId: requestId || randomUUID(),
      text,
      brainOnly: true,
    });

    if (!result) {
      return NextResponse.json(unavailable, { status: 403 });
    }

    // Same shape as the other module assistants (response / actions / conversationId); the full result is kept too.
    return NextResponse.json({ ...result, response: result.message, actions: result.actions, conversationId: result.conversationId });
  } catch (error) {
    // Same handling as the other assistant routes: known refusals keep their message, raw exceptions never leak.
    const failure = safeErpError(error, "projects-assistant");
    return NextResponse.json(failure.body, { status: failure.status });
  }
}
