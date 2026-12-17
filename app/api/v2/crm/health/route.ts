import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import PartyHealth from "@/models/crm/PartyHealth";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { CrmKernelError, refreshPartyHealthForParty } from "@/lib/crm/crmKernel";
import { runCrmAgentsSweepForTenant } from "@/lib/crm/crmAgents";

/** CRM-02: GET /api/v2/crm/health — List PartyHealth scores, optionally filtered by partyId or risk. */
export const GET = withApiRoute(
  { roles: ["admin", "sales", "crm", "manager", "accountant", "support", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const partyId = sp.get("partyId");
    const risk = sp.get("risk");
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (partyId) query.partyId = partyId;
    if (risk) query.risk = risk;
    const items = await PartyHealth.find(query).sort({ score: 1 }).limit(100).lean();
    return NextResponse.json({ success: true, items });
  },
);

/** CRM-02/07: POST /api/v2/crm/health — Recompute PartyHealth for a party or sweep CRM agents. */
export const POST = withApiRoute(
  { roles: ["admin", "sales", "crm", "manager", "accountant"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    try {
      if (body?.partyId) {
        const health = await refreshPartyHealthForParty(
          ctx.tenantId,
          String(body.partyId),
          body.asOf ? new Date(String(body.asOf)) : new Date(),
        );
        return NextResponse.json({ success: true, health });
      }
      if (body?.sweepAgents) {
        const sweep = await runCrmAgentsSweepForTenant(ctx.tenantId);
        return NextResponse.json({ success: true, sweep });
      }
      return NextResponse.json({ success: false, error: "MISSING_TARGET", message: "Provide partyId or sweepAgents: true." }, { status: 400 });
    } catch (err) {
      if (err instanceof CrmKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

