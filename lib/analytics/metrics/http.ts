/**
 * CH-03 shared handler for GET /api/analytics/v1/series and POST /api/analytics/v1/batch.
 * Session → 401; tenant only from the session; RBAC per metric (finance metrics need a finance
 * read role, as middleware.ts gates /api/finance) → 403; unknown metric or bad params → 400.
 */
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { METRICS, SCOPE_ROLES, isMetricId } from "./registry";
import type { SeriesQuery } from "./contract";
import { MetricRequestError, computeSeries } from "./service";

export async function metricsSession(): Promise<{ tenantId: string; role: string } | NextResponse> {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  const user = session.user as any;
  return { tenantId: String(user.tenantId), role: String(user.role ?? "") };
}

/** 400 UNKNOWN_METRIC before schema errors, so a typo names the problem. */
export function unknownMetric(ids: unknown[]): NextResponse | null {
  const bad = ids.find((m) => !isMetricId(m));
  return bad === undefined ? null : NextResponse.json({ error: "UNKNOWN_METRIC", metric: bad }, { status: 400 });
}

// shortcut: role gate only; the plan/module gate (moduleGate.ts) is per path prefix and /api/analytics
// serves several modules. Add a per-scope module check when a tenant without finance can hold a finance role.
export async function respondSeries(ctx: { tenantId: string; role: string }, queries: SeriesQuery[]) {
  const denied = queries.find((q) => !SCOPE_ROLES[METRICS[q.metric].scope].includes(ctx.role));
  if (denied) return NextResponse.json({ error: "FORBIDDEN_METRIC", metric: denied.metric }, { status: 403 });
  try {
    await connectDB();
    return NextResponse.json({ series: await computeSeries(ctx.tenantId, queries) });
  } catch (error) {
    if (error instanceof MetricRequestError) return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    console.error("Analytics series error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
