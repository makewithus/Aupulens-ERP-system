import { isValidAiWindowPolicy } from "@/lib/ai/usagePolicy";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { getAccessibleModules } from "@/lib/middleware/moduleGate";
import {
  assertCountryPackMutable,
  CountryPackError,
  normalizeCountryToPackId,
  packIdToCountryName,
  resolveAccountingStandard,
} from "@/lib/country-packs";

/**
 * Real workspace settings read/write (Phase 3) — Organization.settings had
 * full schema support (branding, tax/GST, currency, AI preferences) and was
 * genuinely read/enforced downstream (lib/ai/tenantAi.ts reads settings.ai),
 * but no route ever let an admin change any of it after org creation. The
 * "Settings" sidebar entry was previously commented out + disabled for
 * exactly this reason.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  if (session.user.role !== "admin" && session.user.role !== "master-admin") {
    return NextResponse.json({ success: false, message: "Forbidden" }, { status: 403 });
  }

  try {
    await connectDB();
    const org = await Organization.findOne({ subdomain: session.user.tenantId })
      .select("name settings tier subscriptionStatus")
      .lean();
    if (!org) return NextResponse.json({ success: false, message: "Organization not found" }, { status: 404 });

    const entitlements = await resolveEntitlements(session.user.tenantId);
    const effectiveModules = getAccessibleModules(
      org.tier,
      org.settings?.enabledModules ?? [],
      org.subscriptionStatus,
      entitlements.source === "assigned" ? entitlements.modules : undefined,
    );
    return NextResponse.json({
      success: true,
      data: {
        name: org.name,
        tier: entitlements.planKey || org.tier,
        settings: { ...(org.settings ?? {}), enabledModules: effectiveModules },
        entitlements,
      },
    }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("[org-settings] database unavailable", error instanceof Error ? error.message : error);
    return NextResponse.json(
      { success: false, message: "Organization settings are temporarily unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } },
    );
  }
}

const EDITABLE_SETTINGS_FIELDS = [
  "logo",
  "themeColor",
  "timezone",
  "currency",
  "country",
  "state",
  "industry",
  "isGstRegistered",
  "gstin",
  "addressLine1",
  "addressLine2",
  "city",
  "pincode",
] as const;

export async function PATCH(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });
  if (session.user.role !== "admin" && session.user.role !== "master-admin") {
    return NextResponse.json({ success: false, message: "Forbidden" }, { status: 403 });
  }

  await connectDB();
  const body = await req.json();
  const policy = body.settings?.ai?.usagePolicy;
  if (policy !== undefined && policy !== null && !isValidAiWindowPolicy(policy)) {
    return NextResponse.json({ success: false, message: "Invalid AI usage policy. Supply an explicit timezone, session duration, and request limits; null means unlimited." }, { status: 400 });
  }

  const org = await Organization.findOne({ subdomain: session.user.tenantId });
  if (!org) return NextResponse.json({ success: false, message: "Organization not found" }, { status: 404 });

  try {
    const incomingCountry = body.settings?.country;
    const incomingPack = body.settings?.countryPack;
    const currentPackId = org.settings?.countryPack?.packId ?? normalizeCountryToPackId(org.settings?.country);
    const currentStandard = resolveAccountingStandard(currentPackId, org.settings?.countryPack?.accountingStandard);

    const nextCountryChanged =
      typeof incomingCountry === "string" && incomingCountry.trim() !== (org.settings?.country ?? "").trim();
    const nextPackRequested = incomingPack && typeof incomingPack === "object" ? incomingPack.packId : undefined;
    const nextStdRequested = incomingPack && typeof incomingPack === "object" ? incomingPack.accountingStandard : undefined;

    if (nextPackRequested !== undefined || nextStdRequested !== undefined || nextCountryChanged) {
      const targetPackId =
        nextPackRequested !== undefined
          ? nextPackRequested
          : nextCountryChanged
            ? normalizeCountryToPackId(incomingCountry)
            : currentPackId;
      if (targetPackId !== "IN" && targetPackId !== "US") {
        throw new CountryPackError("INVALID_COUNTRY_PACK", 422, `Unsupported country pack "${String(targetPackId)}".`);
      }
      const targetStd = resolveAccountingStandard(
        targetPackId,
        nextStdRequested ?? (targetPackId === currentPackId ? currentStandard : undefined),
      );
      // F24: only a change of the resolved pack or standard is locked; a country text that resolves to the same pack is not.
      if (targetPackId !== currentPackId || targetStd !== currentStandard) {
        await assertCountryPackMutable(session.user.tenantId);
      }
      org.settings.countryPack = {
        packId: targetPackId,
        version: 1,
        accountingStandard: targetStd,
      };
      if (!nextCountryChanged && targetPackId !== currentPackId) {
        org.settings.country = packIdToCountryName(targetPackId);
      }
    }
  } catch (err) {
    if (err instanceof CountryPackError) {
      return NextResponse.json({ success: false, message: err.message, code: err.code }, { status: err.status });
    }
    throw err;
  }

  if (typeof body.name === "string" && body.name.trim()) {
    org.name = body.name.trim();
  }

  for (const field of EDITABLE_SETTINGS_FIELDS) {
    if (body.settings && body.settings[field] !== undefined) {
      (org.settings as any)[field] = body.settings[field];
    }
  }

  if (body.settings?.branding) {
    org.settings.branding = { ...org.settings.branding, ...body.settings.branding };
  }

  // AI preferences — model is an Azure deployment name override, left blank
  // to fall back to the platform default (see lib/ai/tenantAi.ts). Only
  // admin/master-admin can reach this route at all (checked above), so no
  // additional confirm step is layered on top of this write — it's a
  // configuration change, not a destructive/financial action.
  if (body.settings?.ai) {
    org.settings.ai = { ...org.settings.ai, ...body.settings.ai };
    if (policy === null) org.settings.ai.usagePolicy = undefined;
  }

  await org.save();

  return NextResponse.json({ success: true, data: { name: org.name, tier: org.tier, settings: org.settings } });
}
