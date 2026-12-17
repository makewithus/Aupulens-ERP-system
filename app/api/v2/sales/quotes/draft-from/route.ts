import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { draftQuoteFromInput } from "@/lib/sales/salesAgents";

/**
 * SAL-07: POST /api/v2/sales/quotes/draft-from
 * Drafts a `sales.quote` proposal from an opportunity, customer email text, or customer PO text via `sales-desk`.
 */
export const POST = withApiRoute(
  { roles: ["admin", "sales", "crm", "manager"], module: "sales" },
  async (req: NextRequest, ctx) => {
    try {
      await connectDB();
      const body = await req.json().catch(() => ({}));
      const res = await draftQuoteFromInput({
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        opportunityId: body.opportunityId,
        partyId: body.partyId,
        customerId: body.customerId,
        emailText: body.emailText,
        poText: body.poText,
        items: Array.isArray(body.items) ? body.items : undefined,
      });
      return NextResponse.json({ success: true, ...res }, { status: 201 });
    } catch (err: any) {
      return NextResponse.json(
        { success: false, error: err?.message ?? "Failed to draft quote proposal" },
        { status: err?.status ?? 422 },
      );
    }
  },
);

