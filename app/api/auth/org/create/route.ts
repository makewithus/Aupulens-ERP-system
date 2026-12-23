import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import { ENTITY_STATUS, SUBSCRIPTION_EVENT_TYPE } from "@/lib/constants/statuses";
import { buildTenantUrl } from "@/lib/config";
import { appendSubscriptionEvent } from "@/lib/billing/appendSubscriptionEvent";
import { Types } from "mongoose";

function normalizeSubdomain(value: string): string {
  return value.trim().toLowerCase();
}

function isValidSubdomain(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(value);
}

import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";
import { buildInitialCountryPack } from "@/lib/country-packs/contract";
import { NEW_COMPANY_KERNEL_SETTINGS } from "@/lib/platform/featureFlags";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session || !session.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const userId = (session.user as any).id as string;
    const currentTenantId = (session.user as any).tenantId as string | undefined;
    if (!currentTenantId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { name, subdomain, coaAdditions, country } = body;

    if (!name || !subdomain) {
      return NextResponse.json(
        { error: "Name and subdomain are required" },
        { status: 400 }
      );
    }

    const normalizedSubdomain = normalizeSubdomain(subdomain);

    if (!isValidSubdomain(normalizedSubdomain) || isReservedSubdomain(normalizedSubdomain)) {
      return NextResponse.json(
        { error: "Subdomain must be a valid DNS-safe slug (lowercase letters, digits, hyphens; no leading/trailing hyphen)" },
        { status: 400 }
      );
    }

    const { applyStartingChartWithRetry, newCompanyChartRows, removeStartingChart, StartingChartError } = await import("@/lib/accounting/startingChart");
    let startingRows: ReturnType<typeof newCompanyChartRows>;
    try {
      startingRows = newCompanyChartRows(coaAdditions, NEW_COMPANY_KERNEL_SETTINGS);
    } catch (chartError) {
      if (chartError instanceof StartingChartError) {
        return NextResponse.json({ error: chartError.message }, { status: 422 });
      }
      throw chartError;
    }

    await connectDB();

    // Check subdomain uniqueness
    const existing = await Organization.findOne({ subdomain: normalizedSubdomain }).lean();
    if (existing) {
      return NextResponse.json({ error: "Subdomain already taken" }, { status: 409 });
    }

    // Look up caller's User record to clone identity into the new org
    const callerUser = await User.findById(userId).lean();
    if (!callerUser) {
      return NextResponse.json({ error: "Caller user not found" }, { status: 404 });
    }

    // Mirror master-admin tenant-creation pattern:
    // 1. Create org with a placeholder ownerUserId
    // 2. Create the caller's admin account in the new org (same credentials — re-auth per org)
    // 3. Update org with the real User _id
    const temporaryOwnerUserId = new Types.ObjectId();
    const organization = await Organization.create({
      name,
      subdomain: normalizedSubdomain,
      ownerUserId: temporaryOwnerUserId,
      // tier / maxUsers / aiCallsPerMonth use schema defaults (starter)
      settings: {
        ledger: { v2: { reports: true } }, // D13: new workspaces start on the ledger store
        kernel: NEW_COMPANY_KERNEL_SETTINGS, // COR-20: new workspaces start on core kernel engines
        countryPack: buildInitialCountryPack(country),
      },
    });

    let ownerUser;
    try {
      ownerUser = await User.create({
        name: callerUser.name,
        email: callerUser.email,
        phone: callerUser.phone || "0000000000",
        password: callerUser.password, // already hashed — same credentials for the new workspace
        role: "admin",
        status: ENTITY_STATUS.ACTIVE,
        tenantId: normalizedSubdomain,
      });

      organization.ownerUserId = ownerUser._id as any;
      await organization.save();

      // COA-05b: retry once; if chart seeding still fails, roll back org and owner user so no account-less org exists.
      await applyStartingChartWithRetry({ tenantId: normalizedSubdomain, createdBy: String(ownerUser._id), rows: startingRows });
    } catch (setupError) {
      console.error("Failed to finish org setup / Chart of Accounts seeding:", setupError);
      if (ownerUser) await removeStartingChart(normalizedSubdomain, String(ownerUser._id)).catch(() => undefined);
      if (ownerUser) await User.deleteOne({ _id: ownerUser._id }).catch(() => undefined);
      await Organization.deleteOne({ _id: organization._id }).catch(() => undefined);
      return NextResponse.json(
        { error: "Could not initialize the organization chart of accounts. Please try again." },
        { status: 500 },
      );
    }

    await appendSubscriptionEvent({
      tenantId: organization.subdomain,
      type: SUBSCRIPTION_EVENT_TYPE.CREATED,
      tier: organization.tier,
    });

    return NextResponse.json(
      {
        message: "Organization created successfully",
        organization: {
          id: organization._id,
          name: organization.name,
          subdomain: organization.subdomain,
          tier: organization.tier,
          url: buildTenantUrl(organization.subdomain),
        },
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    console.error("Self-service org creation error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 }
    );
  }
}
