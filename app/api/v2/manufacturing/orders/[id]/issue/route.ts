import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { issueMaterialsForMo, MfgEngineError } from "@/lib/manufacturing/mfgEngine";

const issueSchema = z.object({
  warehouseId: z.string().optional(),
  occurredAt: z.string().optional(),
  lines: z
    .array(
      z.object({
        productId: z.string().min(1),
        qty: z.number().positive(),
      }),
    )
    .optional(),
});

/** MFG-03: POST /api/v2/manufacturing/orders/[id]/issue — consume RM layers into WIP and post mfg.order.material_issued. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    const raw = await req.json().catch(() => ({}));
    const parsed = issueSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid issue payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const result = await issueMaterialsForMo({
        tenantId: ctx.tenantId,
        moId: id,
        warehouseId: parsed.data.warehouseId,
        lines: parsed.data.lines,
        occurredAt: parsed.data.occurredAt ? new Date(parsed.data.occurredAt) : undefined,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, ...result });
    } catch (err: any) {
      if (err instanceof MfgEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

