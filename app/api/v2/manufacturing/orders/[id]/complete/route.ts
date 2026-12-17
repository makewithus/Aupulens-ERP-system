import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { completeProductionForMo, MfgEngineError } from "@/lib/manufacturing/mfgEngine";

const completeSchema = z.object({
  completedQty: z.number().positive().optional(),
  closeOrder: z.boolean().default(true),
  occurredAt: z.string().optional(),
  byproducts: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qty: z.number().positive(),
        valueMinor: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  inspectionChecklist: z
    .array(
      z.object({
        check: z.string().min(1),
        passed: z.boolean(),
        measured: z.string().optional(),
        notes: z.string().optional(),
      }),
    )
    .optional(),
});

/** MFG-03/05: POST /api/v2/manufacturing/orders/[id]/complete — QC gate, FG inbound layer at actual WIP cost & WIP close. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    const raw = await req.json().catch(() => ({}));
    const parsed = completeSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid completion payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const result = await completeProductionForMo({
        tenantId: ctx.tenantId,
        moId: id,
        completedQty: parsed.data.completedQty,
        closeOrder: parsed.data.closeOrder,
        byproducts: parsed.data.byproducts,
        inspectionChecklist: parsed.data.inspectionChecklist,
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

