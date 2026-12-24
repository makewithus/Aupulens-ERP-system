import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { Types } from "mongoose";
import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import { ENTITY_STATUS, SUBSCRIPTION_EVENT_TYPE } from "@/lib/constants/statuses";
import { appendSubscriptionEvent } from "@/lib/billing/appendSubscriptionEvent";
import { getCountryInfo } from "@/lib/constants/countries";
import { buildInitialCountryPack } from "@/lib/country-packs/contract";
import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";
import { createSignupToken } from "@/lib/auth/signupToken";
import { NEW_COMPANY_KERNEL_SETTINGS } from "@/lib/platform/featureFlags";

const subdomainTaken = () =>
  NextResponse.json(
    { error: "This workspace subdomain is already taken. To join an existing workspace, ask its administrator for an invitation." },
    { status: 409 },
  );

function isValidTenantSlug(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(value);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      name,
      email,
      phone,
      password,
      companyName,
      subdomain,
      tenantId: bodyTenantId,
      country,
      state,
      industry,
      isGstRegistered,
      enabledModules,
      coaAdditions,
    } = body;

    if (!name || !email || !phone || !password) {
      return NextResponse.json(
        { error: "All fields are required" },
        { status: 400 },
      );
    }

    const { newCompanyChartRows, StartingChartError, applyStartingChartWithRetry, removeStartingChart } = await import("@/lib/accounting/startingChart");
    let startingRows: ReturnType<typeof newCompanyChartRows>;
    try {
      startingRows = newCompanyChartRows(coaAdditions, NEW_COMPANY_KERNEL_SETTINGS, industry);
    } catch (chartError) {
      if (chartError instanceof StartingChartError) {
        return NextResponse.json({ error: chartError.message }, { status: 422 });
      }
      throw chartError;
    }

    // Email validation
    const emailRegex = /^\S+@\S+\.\S+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { error: "Invalid email format" },
        { status: 400 },
      );
    }

    // Password validation
    if (password.length < 6) {
      return NextResponse.json(
        { error: "Password must be at least 6 characters" },
        { status: 400 },
      );
    }

    // C-41: public signup only ever creates a NEW workspace and its first admin.
    // Joining an existing workspace goes through invitations (/api/auth/org/invite + accept).
    const headerTenantId = req.headers.get("x-tenant-id");
    const tenantId = String(subdomain || bodyTenantId || headerTenantId || "").trim().toLowerCase();
    const normalizedEmail = email.toLowerCase().trim();

    if (!tenantId || isReservedSubdomain(tenantId) || !isValidTenantSlug(tenantId)) {
      return NextResponse.json(
        { error: "Choose a workspace subdomain: lowercase letters, digits and hyphens, not a reserved name" },
        { status: 400 },
      );
    }

    await connectDB();

    // Users without an Organization document still own the tenant id.
    if (
      (await Organization.exists({ subdomain: tenantId })) ||
      (await User.exists({ tenantId }))
    ) {
      return subdomainTaken();
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 12);

    const temporaryOwnerUserId = new Types.ObjectId();
    const countryInfo = getCountryInfo(country || "India");
    let organization;
    try {
      // The unique subdomain index decides concurrent signups for the same name, before any user exists.
      organization = await Organization.create({
        name: companyName || `${name}'s Organization`,
        subdomain: tenantId,
        ownerUserId: temporaryOwnerUserId,
        settings: {
          themeColor: "#3b82f6",
          timezone: countryInfo.timezone,
          currency: countryInfo.currencyCode,
          country: country || "India",
          state: state || "",
          industry: industry || "",
          isGstRegistered: !!isGstRegistered,
          enabledModules: enabledModules || [],
          ledger: { v2: { reports: true } }, // D13: new workspaces start on the ledger store
          kernel: NEW_COMPANY_KERNEL_SETTINGS, // COR-20: new workspaces start on core kernel engines
          countryPack: buildInitialCountryPack(country),
        },
      });
    } catch (error: unknown) {
      if ((error as { code?: number }).code === 11000) return subdomainTaken();
      throw error;
    }

    const signupToken = createSignupToken(); // C-24: only the hash is stored

    let user;
    try {
      user = await User.create({
        name: String(name).trim(),
        email: normalizedEmail,
        phone: String(phone).trim(),
        password: hashedPassword,
        role: "admin",
        status: ENTITY_STATUS.ACTIVE,
        dateOfJoining: new Date(),
        tenantId,
        tempToken: signupToken.tokenHash,
        tempTokenExpiry: signupToken.expiry,
      });
      organization.ownerUserId = user._id as Types.ObjectId;
      await organization.save();
    } catch (error) {
      // Nobody may reclaim a user-less workspace (C-41), so don't leave one behind.
      if (user) await User.deleteOne({ _id: user._id });
      await Organization.deleteOne({ _id: organization._id });
      throw error;
    }

    // Real billing-history event (Phase 3) — org.tier uses the schema
    // default ("starter") at this point, no real payment has occurred
    // yet (no payment gateway wired in — see lib/sales/paymentGateway.ts).
    // Best-effort: the "created" event is display history only (billing history, platform views); the
    // workspace already exists, so failing the signup here would only make a retry hit 409.
    try {
      await appendSubscriptionEvent({
        tenantId: organization.subdomain,
        type: SUBSCRIPTION_EVENT_TYPE.CREATED,
        tier: organization.tier,
      });
    } catch (eventError) {
      console.error("Failed to record the signup subscription event:", eventError);
    }

    // COA-05b: retry once; if chart seeding still fails, roll back the org and user so no account-less org exists.
    try {
      await applyStartingChartWithRetry({ tenantId, createdBy: String(user._id), rows: startingRows });
    } catch (coaError) {
      console.error("Failed to seed Chart of Accounts on registration:", coaError);
      await removeStartingChart(tenantId, String(user._id)).catch(() => undefined);
      await User.deleteOne({ _id: user._id }).catch(() => undefined);
      await Organization.deleteOne({ _id: organization._id }).catch(() => undefined);
      return NextResponse.json(
        { error: "Could not initialize the chart of accounts. Please try again." },
        { status: 500 },
      );
    }

    return NextResponse.json(
      {
        message: "Admin account created successfully",
        tempToken: signupToken.token,
        user: {
          id: String(user._id),
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: user.role,
          status: user.status,
          tenantId: user.tenantId,
        },
      },
      { status: 201 },
    );
  } catch (error: unknown) {
    console.error("Registration error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}
