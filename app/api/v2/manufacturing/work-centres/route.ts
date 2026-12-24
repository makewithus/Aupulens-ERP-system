import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import WorkCentre from "@/models/manufacturing/WorkCentre";

const createWcSchema = z.object({
  code: z.string().min(1).trim(),
  name: z.string().min(1).trim(),
  orgUnitId: z.string().optional(),
  capacityHoursPerDay: z.number().nonnegative().default(8),
  shiftsPerDay: z.number().int().positive().default(1),
  hourlyOverheadRateMinor: z.number().int().nonnegative().default(0),
  hourlyLabourRateMinor: z.number().int().nonnegative().default(0),
  efficiencyPct: z.number().min(1).max(200).default(100),
});

/** MFG-01: GET /api/v2/manufacturing/work-centres */
export const GET = withApiRoute(
  { roles: ["admin", "manufacturing", "inventory", "manager", "accountant", "auditor"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const workCentres = await WorkCentre.find({ tenantId: ctx.tenantId }).sort({ code: 1 }).lean();
    return NextResponse.json({ success: true, workCentres });
  },
);

/** MFG-01: POST /api/v2/manufacturing/work-centres */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = createWcSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid work centre payload", details: parsed.error.issues }, { status: 422 });
    }
    const wc = await WorkCentre.create({
      tenantId: ctx.tenantId,
      ...parsed.data,
      code: parsed.data.code.toUpperCase(),
    });
    return NextResponse.json({ success: true, workCentre: wc }, { status: 201 });
  },
);

