import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import StatutoryScheme, { type StatutorySchemeCode } from "@/models/hr/StatutoryScheme";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { seedStatutorySchemesForTenant, validateSchemeParams } from "@/lib/hr/statutorySchemes";

/** HR-03: GET /api/v2/hr/statutory-schemes — list versioned statutory scheme rows for the tenant. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "hr", "finance", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const code = sp.get("code")?.trim().toUpperCase();
    const stateCode = sp.get("stateCode")?.trim().toUpperCase();

    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (code) filter.code = code;
    if (stateCode) filter.stateCode = stateCode;

    let rows = await StatutoryScheme.find(filter).sort({ code: 1, stateCode: 1, effectiveFrom: -1 }).lean();
    if (!rows.length && !code && !stateCode) {
      await seedStatutorySchemesForTenant(ctx.tenantId);
      rows = await StatutoryScheme.find(filter).sort({ code: 1, stateCode: 1, effectiveFrom: -1 }).lean();
    }
    return NextResponse.json({ success: true, schemes: rows });
  },
);

/** HR-03: POST /api/v2/hr/statutory-schemes — create a dated statutory scheme row (Zod-validated per code). */
export const POST = withApiRoute(
  { roles: ["admin", "hr"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const code = String(body?.code || "").trim().toUpperCase() as StatutorySchemeCode;
    const stateCode = body?.stateCode ? String(body.stateCode).trim().toUpperCase() : undefined;
    const effectiveFrom = body?.effectiveFrom ? new Date(body.effectiveFrom) : new Date();
    const effectiveTo = body?.effectiveTo ? new Date(body.effectiveTo) : null;
    const source = String(body?.source || "Admin update [verify before live run]").trim();

    if (Number.isNaN(effectiveFrom.getTime())) {
      return NextResponse.json({ error: "Valid effectiveFrom date is required.", code: "INVALID_DATE" }, { status: 422 });
    }
    let validatedParams: Record<string, unknown>;
    try {
      validatedParams = validateSchemeParams(code, body?.params);
    } catch (err: any) {
      return NextResponse.json({ error: err.message, code: "INVALID_SCHEME_PARAMS" }, { status: 422 });
    }

    const row = await StatutoryScheme.findOneAndUpdate(
      { tenantId: ctx.tenantId, code, stateCode: stateCode ?? null, effectiveFrom },
      {
        $set: {
          effectiveTo,
          params: validatedParams,
          source,
          verificationStatus: body?.verificationStatus === "VERIFIED" ? "VERIFIED" : "REVIEW_REQUIRED",
          createdBy: ctx.userId,
        },
      },
      { upsert: true, new: true, runValidators: true },
    ).lean();

    return NextResponse.json({ success: true, scheme: row }, { status: 201 });
  },
);

