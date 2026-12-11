import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { requireAdmin } from "@/lib/auth/requireAdmin";
import OrgUnit, { ORG_LEVELS } from "@/models/admin/OrgUnit";
import { buildTree, isValidChildLevel } from "@/lib/org/hierarchy";
import { CountryPackError, isCountryPackId, resolveAccountingStandard } from "@/lib/country-packs/contract";
import { validateGstin } from "@/lib/sales/gstinLookup";
import { syncOrgUnitDimension } from "@/lib/org/dimensions";

/**
 * 8-level org hierarchy (6.8). GET returns the tenant's org tree; POST creates a
 * node, validating parent/child level order and computing the materialized path.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  const adminGuard = requireAdmin(session);
  if (adminGuard) return adminGuard;

  await dbConnect();
  const units = await OrgUnit.find({ tenantId: session.user.tenantId }).sort({ level: 1, name: 1 }).lean();
  return NextResponse.json({ success: true, data: { units, tree: buildTree(units as any[]) } });
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  const guard = requireTenantId(session);
  if (guard) return guard;
  const adminGuard = requireAdmin(session);
  if (adminGuard) return adminGuard;

  const body = await req.json();
  const { name, level, parentId, code, localization, countryPack, gstin, dimensionId, managerPartyId, active, createDimension, linkedDepartmentId, linkedEmployeeId } = body;

  if (!name || !level) return NextResponse.json({ success: false, message: "name and level are required" }, { status: 400 });
  if (!ORG_LEVELS.includes(level)) return NextResponse.json({ success: false, message: `level must be one of: ${ORG_LEVELS.join(", ")}` }, { status: 400 });

  let cleanGstin: string | undefined;
  let stateCode: string | undefined;
  if (typeof gstin === "string" && gstin.trim()) {
    const check = validateGstin(gstin);
    if (!check.ok) {
      return NextResponse.json({ success: false, message: check.error || "Invalid GSTIN", code: "INVALID_GSTIN" }, { status: 422 });
    }
    cleanGstin = check.gstin;
    stateCode = cleanGstin.slice(0, 2);
  }

  await dbConnect();

  let path: any[] = [];
  let parentLevel: any = null;
  if (parentId) {
    const parent = await OrgUnit.findOne({ _id: parentId, tenantId: session.user.tenantId }).lean<{ _id: any; level: any; path: any[] }>();
    if (!parent) return NextResponse.json({ success: false, message: "Parent unit not found" }, { status: 404 });
    parentLevel = parent.level;
    path = [...(parent.path || []), parent._id];
  }

  const levelCheck = isValidChildLevel(parentLevel, level);
  if (!levelCheck.ok) return NextResponse.json({ success: false, message: levelCheck.error }, { status: 400 });

  let validatedCountryPack: { packId: "IN" | "US"; version: number; accountingStandard: "IND_AS" | "IGAAP" | "US_GAAP" } | undefined;
  if (countryPack !== undefined) {
    if (level !== "Company") {
      return NextResponse.json(
        { success: false, message: "countryPack may only be configured on Company-level org units.", code: "COMPANY_LEVEL_REQUIRED" },
        { status: 422 },
      );
    }
    if (!countryPack || typeof countryPack !== "object" || !isCountryPackId((countryPack as { packId?: unknown }).packId)) {
      return NextResponse.json(
        { success: false, message: "Invalid countryPack. Expected packId: IN or US.", code: "INVALID_COUNTRY_PACK" },
        { status: 422 },
      );
    }
    try {
      const packId = (countryPack as { packId: "IN" | "US" }).packId;
      const accountingStandard = resolveAccountingStandard(packId, (countryPack as { accountingStandard?: unknown }).accountingStandard);
      validatedCountryPack = { packId, version: 1, accountingStandard };
    } catch (err) {
      if (err instanceof CountryPackError) {
        return NextResponse.json({ success: false, message: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  }

  const unit = await OrgUnit.create({
    tenantId: session.user.tenantId,
    name, code, level,
    parentId: parentId || null,
    path,
    localization: localization || {},
    ...(validatedCountryPack ? { countryPack: validatedCountryPack } : {}),
    ...(cleanGstin ? { gstin: cleanGstin, stateCode } : {}),
    ...(dimensionId ? { dimensionId } : {}),
    ...(managerPartyId ? { managerPartyId } : {}),
    ...(active !== undefined ? { active: Boolean(active) } : {}),
    linkedDepartmentId: linkedDepartmentId || undefined,
    linkedEmployeeId: linkedEmployeeId || undefined,
    createdBy: session.user.id,
  });

  if (createDimension && !dimensionId) {
    await syncOrgUnitDimension(session.user.tenantId, String(unit._id));
    const refreshed = await OrgUnit.findById(unit._id).lean();
    return NextResponse.json({ success: true, data: refreshed ?? unit });
  }

  return NextResponse.json({ success: true, data: unit });
}
