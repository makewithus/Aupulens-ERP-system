import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { MfgEngineError, reportOperationForMo } from "@/lib/manufacturing/mfgEngine";

const opSchema = z.object({
  operationSeq: z.number().int().positive(),
  workCentreId: z.string().min(1),
  goodQty: z.number().nonnegative(),
  scrapQty: z.number().nonnegative().default(0),
  reworkQty: z.number().nonnegative().default(0),
  downtimeMinutes: z.number().nonnegative().default(0),
  downtimeReason: z.string().optional(),
  machineHours: z.number().nonnegative().default(0),
  labourHours: z.number().nonnegative().default(0),
  overheadOverrideMinor: z.number().int().nonnegative().optional(),
  labourOverrideMinor: z.number().int().nonnegative().optional(),
  subcontractorMinor: z.number().int().nonnegative().optional(),
  scrapValueMinor: z.number().int().nonnegative().optional(),
  occurredAt: z.string().optional(),
});

/** MFG-04: POST /api/v2/manufacturing/orders/[id]/report-operation — record time, downtime, scrap & WIP GL conversion. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    const raw = await req.json().catch(() => null);
    const parsed = opSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid operation report payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const result = await reportOperationForMo({
        tenantId: ctx.tenantId,
        moId: id,
        ...parsed.data,
        occurredAt: parsed.data.occurredAt ? new Date(parsed.data.occurredAt) : undefined,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, ...result }, { status: 201 });
    } catch (err: any) {
      if (err instanceof MfgEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

