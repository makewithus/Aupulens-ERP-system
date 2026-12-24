import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import Routing from "@/models/manufacturing/Routing";

const createRoutingSchema = z.object({
  code: z.string().min(1).trim(),
  name: z.string().min(1).trim(),
  version: z.number().int().positive().default(1),
  operations: z
    .array(
      z.object({
        seq: z.number().int().positive(),
        name: z.string().min(1),
        workCentreId: z.string().min(1),
        setupMinutes: z.number().nonnegative().default(0),
        runMinutesPerUnit: z.number().nonnegative().default(0),
        isSubcontract: z.boolean().default(false),
        vendorPartyId: z.string().optional(),
        subcontractRateMinor: z.number().int().nonnegative().default(0),
      }),
    )
    .min(1),
});

/** MFG-01: GET /api/v2/manufacturing/routings */
export const GET = withApiRoute(
  { roles: ["admin", "manufacturing", "inventory", "manager", "accountant", "auditor"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const routings = await Routing.find({ tenantId: ctx.tenantId }).sort({ code: 1, version: -1 }).lean();
    return NextResponse.json({ success: true, routings });
  },
);

/** MFG-01: POST /api/v2/manufacturing/routings */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = createRoutingSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid routing payload", details: parsed.error.issues }, { status: 422 });
    }
    const routing = await Routing.create({
      tenantId: ctx.tenantId,
      ...parsed.data,
      code: parsed.data.code.toUpperCase(),
    });
    return NextResponse.json({ success: true, routing }, { status: 201 });
  },
);

