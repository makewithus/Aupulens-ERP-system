import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { StatementLayout, LayoutVersion } from "@/models/finance/StatementLayout";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  applyNaturalLayoutEdit,
  buildAdaptiveManagementLayout,
  LayoutBuilderError,
  undoLayoutVersion,
} from "@/lib/accounting/statements/layoutBuilder";

const READ_ROLES = ["admin", "master-admin", "finance", "accountant", "auditor", "owner"] as const;
const WRITE_ROLES = ["admin", "master-admin", "finance", "accountant"] as const;

export const GET = withApiRoute({ roles: READ_ROLES }, async (_req, ctx) => {
  await connectDB();
  const layout = await StatementLayout.findOne({ tenantId: ctx.tenantId, statementType: "pl", view: "management" }).lean();
  const versions = layout
    ? await LayoutVersion.find({ tenantId: ctx.tenantId, layoutId: layout._id }).sort({ version: -1 }).limit(10).lean()
    : [];
  return NextResponse.json({ layout, versions });
});

export const POST = withApiRoute({ roles: WRITE_ROLES }, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "generate");
  try {
    if (action === "edit") {
      const layout = await applyNaturalLayoutEdit(ctx.tenantId, String(body?.instruction ?? ""), ctx.userId);
      return NextResponse.json({ layout });
    }
    if (action === "undo") {
      const layout = await undoLayoutVersion(ctx.tenantId, ctx.userId);
      return NextResponse.json({ layout });
    }
    const layout = await buildAdaptiveManagementLayout(ctx.tenantId, {
      from: String(body?.from ?? "2026-04-01"),
      to: String(body?.to ?? "2027-03-31"),
      archetype: typeof body?.archetype === "string" ? body.archetype : undefined,
      userId: ctx.userId,
    });
    return NextResponse.json({ layout });
  } catch (err) {
    if (err instanceof LayoutBuilderError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    throw err;
  }
});

