import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { hasPermission } from "@/lib/platform/access/permissions";
import { explainShadowDiff } from "@/lib/accounting/shadowDiff";

/** QA-05 (D43): record why a shadow difference is expected. Needs finance.rules.edit; audited on the hash chain. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireKernelSession();
  if (ctx.error) return ctx.error;
  if (!hasPermission(ctx.actor, "finance.rules.edit")) return NextResponse.json({ error: "finance.rules.edit permission required", code: "FORBIDDEN" }, { status: 403 });
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { reason?: unknown } | null;
  try {
    const row = await explainShadowDiff(ctx.tenantId, id, { kind: "user", id: ctx.actor.id, ...(ctx.actor.name ? { name: ctx.actor.name } : {}) }, String(body?.reason ?? ""));
    return NextResponse.json({ success: true, shadowDiff: row });
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    if (e.status) return NextResponse.json({ error: e.message, code: e.code }, { status: e.status });
    throw err;
  }
}
