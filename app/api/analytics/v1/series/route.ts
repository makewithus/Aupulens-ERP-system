import { NextRequest, NextResponse } from "next/server";
import { seriesQuerySchema } from "@/lib/analytics/metrics/contract";
import { metricsSession, respondSeries, unknownMetric } from "@/lib/analytics/metrics/http";

/** CH-03 (PRD §63.4.2): GET /api/analytics/v1/series?metric=fin.revenue&from=2026-04-01&to=2026-11-30&grain=month&compare=prev_year */
export async function GET(req: NextRequest) {
  const ctx = await metricsSession();
  if (ctx instanceof NextResponse) return ctx;
  const params = Object.fromEntries(new URL(req.url).searchParams);
  const unknown = unknownMetric([params.metric]);
  if (unknown) return unknown;
  const parsed = seriesQuerySchema.safeParse(params);
  if (!parsed.success) return NextResponse.json({ error: "BAD_REQUEST", issues: parsed.error.issues }, { status: 400 });
  const res = await respondSeries(ctx, [parsed.data]);
  if (res.status !== 200) return res;
  const { series } = await res.json();
  return NextResponse.json(series[0]);
}
