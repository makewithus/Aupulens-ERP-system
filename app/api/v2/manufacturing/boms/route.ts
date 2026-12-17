import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import Bom from "@/models/manufacturing/Bom";
import { computeBomRollUpCostMinor, createVersionedBom, MfgEngineError } from "@/lib/manufacturing/mfgEngine";

const createBomSchema = z.object({
  itemId: z.string().min(1),
  number: z.string().optional(),
  bomType: z.enum(["manufacture", "kit", "subcontract"]).optional(),
  qtyBase: z.number().positive().default(1),
  routingId: z.string().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        itemCode: z.string().optional(),
        qtyPer: z.number().positive(),
        uom: z.string().optional(),
        scrapPct: z.number().min(0).max(99).default(0),
        operationSeq: z.number().int().positive().optional(),
      }),
    )
    .min(1),
  byproducts: z
    .array(
      z.object({
        itemId: z.string().min(1),
        itemCode: z.string().optional(),
        qtyPer: z.number().positive(),
        uom: z.string().optional(),
        costCreditPct: z.number().min(0).max(100).default(0),
      }),
    )
    .optional(),
});

/** MFG-01: GET /api/v2/manufacturing/boms?itemId=...&rollup=1 */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (sp.get("itemId")) filter.itemId = sp.get("itemId");

    const boms = await Bom.find(filter).sort({ itemId: 1, version: -1 }).lean<any[]>();
    if (sp.get("rollup") === "1") {
      const enriched = await Promise.all(
        boms.map(async (b) => ({
          ...b,
          rollup: await computeBomRollUpCostMinor(ctx.tenantId, b).catch(() => null),
        })),
      );
      return NextResponse.json({ success: true, boms: enriched });
    }
    return NextResponse.json({ success: true, boms });
  },
);

/** MFG-01: POST /api/v2/manufacturing/boms — creates versioned BOM with cycle detection and cost roll-up. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = createBomSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid BOM payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const { bom, rollup } = await createVersionedBom({
        tenantId: ctx.tenantId,
        ...parsed.data,
        actorId: ctx.userId,
      });
      return NextResponse.json({ success: true, bom, rollup }, { status: 201 });
    } catch (err: any) {
      if (err instanceof MfgEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

