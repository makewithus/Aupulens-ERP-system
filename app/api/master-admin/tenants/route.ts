import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import bcrypt from "bcryptjs";
import {
  ENTITY_STATUS,
  ORGANIZATION_STATUS,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
} from "@/lib/constants/statuses";
import { buildTenantUrl } from "@/lib/config";
import { Types } from "mongoose";
import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";
import { isValidSubdomainSlug, normalizeSubdomainSlug } from "@/lib/tenant/host";
import { requireMasterAdminSession } from "@/lib/tenant/masterAdminAuth";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { buildInitialCountryPack } from "@/lib/country-packs/contract";
import { NEW_COMPANY_KERNEL_SETTINGS } from "@/lib/platform/featureFlags";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function GET(req: NextRequest) {
  try {
    const authResult = await requireMasterAdminSession(req);
    if (authResult.errorResponse) return authResult.errorResponse;

    await connectDB();
    const organizations = await Organization.find()
      .populate("ownerUserId", "email name phone")
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json({ organizations }, { status: 200 });
  } catch (error: unknown) {
    console.error("Get tenants error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireMasterAdminSession(req);
    if (authResult.errorResponse) return authResult.errorResponse;
    const actor = authResult.actor!;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const rawSubdomain = typeof body.subdomain === "string" ? body.subdomain : "";
    const ownerEmail = typeof body.ownerEmail === "string" ? body.ownerEmail.trim().toLowerCase() : "";
    const ownerPassword = typeof body.ownerPassword === "string" ? body.ownerPassword : "";

    if (!name || !rawSubdomain || !ownerEmail || !ownerPassword) {
      return NextResponse.json(
        { error: "Name, subdomain, owner email, and password are required" },
        { status: 400 },
      );
    }
    if (!EMAIL_PATTERN.test(ownerEmail)) {
      return NextResponse.json(
        { error: "Please provide a valid owner email address" },
        { status: 400 },
      );
    }
    if (ownerPassword.length < 8) {
      return NextResponse.json(
        { error: "Owner password must be at least 8 characters" },
        { status: 400 },
      );
    }

    const normalizedSubdomain = normalizeSubdomainSlug(rawSubdomain);
    if (!isValidSubdomainSlug(normalizedSubdomain) || isReservedSubdomain(normalizedSubdomain)) {
      return NextResponse.json(
        { error: "Subdomain must be a valid DNS-safe slug and not a reserved name" },
        { status: 400 },
      );
    }

    const { applyStartingChartWithRetry, newCompanyChartRows, removeStartingChart, StartingChartError } = await import("@/lib/accounting/startingChart");
    let startingRows: ReturnType<typeof newCompanyChartRows>;
    try {
      startingRows = newCompanyChartRows(body.coaAdditions, NEW_COMPANY_KERNEL_SETTINGS);
    } catch (chartError) {
      if (chartError instanceof StartingChartError) {
        return NextResponse.json({ error: chartError.message }, { status: 422 });
      }
      throw chartError;
    }

    await connectDB();

    const existingOrg = await Organization.findOne({
      subdomain: normalizedSubdomain,
    });
    if (existingOrg) {
      return NextResponse.json(
        { error: "Subdomain already exists" },
        { status: 409 },
      );
    }

    const existingOwner = await User.findOne({
      tenantId: normalizedSubdomain,
      email: ownerEmail,
    });
    if (existingOwner) {
      return NextResponse.json(
        { error: "Owner email already exists for this tenant" },
        { status: 409 },
      );
    }

    const temporaryOwnerUserId = new Types.ObjectId();
    const organization = await Organization.create({
      name,
      subdomain: normalizedSubdomain,
      status: ORGANIZATION_STATUS.ACTIVE,
      ownerUserId: temporaryOwnerUserId,
      settings: {
        ledger: { v2: { reports: true } }, // D13: new workspaces start on the ledger store
        kernel: NEW_COMPANY_KERNEL_SETTINGS, // COR-20: new workspaces start on core kernel engines
        countryPack: buildInitialCountryPack(typeof body.country === "string" ? body.country : undefined),
      },
    });

    let ownerUser;
    try {
      const hashedPassword = await bcrypt.hash(ownerPassword, 12);
      ownerUser = await User.create({
        name: `${name} Admin`,
        email: ownerEmail,
        phone: "0000000000",
        password: hashedPassword,
        role: "admin",
        status: ENTITY_STATUS.ACTIVE,
        tenantId: normalizedSubdomain,
      });

      organization.ownerUserId = ownerUser._id as any;
      await organization.save();

      await applyStartingChartWithRetry({ tenantId: normalizedSubdomain, createdBy: String(ownerUser._id), rows: startingRows });
    } catch (innerErr) {
      if (ownerUser) await removeStartingChart(normalizedSubdomain, String(ownerUser._id)).catch(() => {});
      await Organization.findByIdAndDelete(organization._id).catch(() => {});
      await User.deleteMany({ tenantId: normalizedSubdomain, email: ownerEmail }).catch(() => {});
      throw innerErr;
    }

    await emitPlatformAuditEvent({
      actor,
      tenantId: normalizedSubdomain,
      eventCategory: PLATFORM_EVENT_CATEGORY.ORGANISATION,
      eventType: PLATFORM_EVENT_TYPE.ORGANIZATION_CREATED,
      severity: PLATFORM_SEVERITY.INFO,
      entityType: "Organization",
      entityId: String(organization._id),
      ipAddress: actor.ip,
      userAgent: actor.userAgent,
      newValue: { name: organization.name, subdomain: organization.subdomain },
      metadata: { source: "master_admin" },
    });

    return NextResponse.json(
      {
        message: "Tenant created successfully",
        tenant: {
          id: organization._id,
          name: organization.name,
          subdomain: organization.subdomain,
          url: buildTenantUrl(organization.subdomain),
        },
      },
      { status: 201 },
    );
  } catch (error: unknown) {
    console.error("Create tenant error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}
