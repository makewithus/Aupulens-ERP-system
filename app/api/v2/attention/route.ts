import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { INBOX_MODULES, listInbox, type InboxState } from "@/lib/agents/proposals";
import { ATTENTION_KINDS } from "@/models/ai/AiAttentionItem";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-10: the cross-module Inbox (attention items visible to this user), optionally filtered by module, kind and state. */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const moduleFilter = sp.get("module") || undefined;
    const kind = sp.get("kind") || undefined;
    const state = (sp.get("state") || "open") as InboxState;
    if (moduleFilter && !INBOX_MODULES.includes(moduleFilter)) return NextResponse.json({ error: "Unknown module", code: "BAD_FILTER" }, { status: 400 });
    if (kind && !(ATTENTION_KINDS as readonly string[]).includes(kind)) return NextResponse.json({ error: "Unknown kind", code: "BAD_FILTER" }, { status: 400 });
    if (!["open", "snoozed", "done"].includes(state)) return NextResponse.json({ error: "Unknown state", code: "BAD_FILTER" }, { status: 400 });
    const items = await listInbox(ctx.tenantId, { id: ctx.actor.id, role: ctx.actor.role }, { module: moduleFilter, kind, state, limit: Number(sp.get("limit")) || 50 });
    return NextResponse.json({ success: true, items });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
