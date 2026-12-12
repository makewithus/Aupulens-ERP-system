import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { requireAdmin } from "@/lib/auth/requireAdmin";
import { TwinError, parseScenario, simulateScenario } from "@/lib/twin/scenarios";

/**
 * PLT-12 Business Twin: POST { scenario: { kind: late_payment | supplier_delay | hiring_plan | price_rise, … }, weeks? }
 * → weekly cash curve (paise), baseline vs scenario, from the balances and dry-run postings. Writes nothing.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const guard = requireTenantId(session) ?? requireAdmin(session);
  if (guard) return guard;

  const body = await req.json().catch(() => ({}));
  try {
    const scenario = parseScenario(body?.scenario);
    await dbConnect();
    const data = await simulateScenario(session.user.tenantId, scenario, { weeks: Number(body?.weeks) || undefined });
    return NextResponse.json({ success: true, data });
  } catch (err) {
    if (err instanceof TwinError) return NextResponse.json({ success: false, code: err.code, message: err.message }, { status: err.status });
    throw err;
  }
}
