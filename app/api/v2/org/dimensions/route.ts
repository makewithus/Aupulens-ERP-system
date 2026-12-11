import { NextRequest, NextResponse } from "next/server";
import Dimension, { DIMENSION_KINDS } from "@/models/finance/Dimension";
import { requireKernelSession } from "@/lib/kernel/http";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-04 (CM03 p. 7, FTG p. 33): GET & POST /api/v2/org/dimensions.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await Dimension.init().catch(() => {});

    const kind = req.nextUrl.searchParams.get("kind")?.trim();
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (kind && (DIMENSION_KINDS as readonly string[]).includes(kind)) filter.kind = kind;

    const dimensions = await Dimension.find(filter).sort({ kind: 1, code: 1 }).lean();
    return NextResponse.json({ success: true, dimensions });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await Dimension.init().catch(() => {});

    const body = await req.json();
    const kind = body?.kind;
    const code = String(body?.code ?? "").trim().toUpperCase();
    const name = String(body?.name ?? "").trim();

    if (!(DIMENSION_KINDS as readonly string[]).includes(kind)) {
      return NextResponse.json(
        { error: `kind must be one of: ${DIMENSION_KINDS.join(", ")}`, code: "VALIDATION_ERROR" },
        { status: 422 },
      );
    }
    if (!code || !name) {
      return NextResponse.json({ error: "code and name are required", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const doc = await Dimension.findOneAndUpdate(
      { tenantId: ctx.tenantId, kind, code },
      {
        $set: {
          name,
          ...(body.orgUnitId ? { orgUnitId: body.orgUnitId } : {}),
          ...(body.parentId ? { parentId: body.parentId } : {}),
          active: body.active !== false,
        },
      },
      { upsert: true, new: true, runValidators: true },
    ).lean();

    return NextResponse.json({ success: true, dimension: doc }, { status: 201 });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

