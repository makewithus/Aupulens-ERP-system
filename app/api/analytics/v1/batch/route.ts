import { NextRequest, NextResponse } from "next/server";
import { batchSchema } from "@/lib/analytics/metrics/contract";
import { metricsSession, respondSeries, unknownMetric } from "@/lib/analytics/metrics/http";

/** CH-03 (PRD §63.4.2): POST /api/analytics/v1/batch { series: [query, …] }, up to 12 series, one ledger read. */
export async function POST(req: NextRequest) {
  const ctx = await metricsSession();
  if (ctx instanceof NextResponse) return ctx;
  const body = await req.json().catch(() => null);
  const unknown = Array.isArray(body?.series) ? unknownMetric(body.series.map((q: any) => q?.metric)) : null;
  if (unknown) return unknown;
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "BAD_REQUEST", issues: parsed.error.issues }, { status: 400 });
  return respondSeries(ctx, parsed.data.series);
}
