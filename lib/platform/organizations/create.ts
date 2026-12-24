import { Types } from "mongoose";
import bcrypt from "bcryptjs";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import OrganizationType from "@/models/platform/OrganizationType";
import { appendSubscriptionEvent } from "@/lib/billing/appendSubscriptionEvent";
import { getCountryInfo } from "@/lib/constants/countries";
import { buildInitialCountryPack } from "@/lib/country-packs/contract";
import { NEW_COMPANY_KERNEL_SETTINGS } from "@/lib/platform/featureFlags";
import {
  ADMIN_CAPABILITY,
  ENTITY_STATUS,
  ORGANIZATION_STATUS,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
  SUBSCRIPTION_EVENT_TYPE,
  type OrganizationTypeKey,
  type PlanKeyType,
} from "@/lib/constants/statuses";
import { AdminActor } from "@/lib/platform/auth/types";
import { requireCapability } from "@/lib/platform/auth/adminRbac";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { assignPlan } from "@/lib/platform/entitlements/assignPlan";
import {
  applyStartingChart,
  newCompanyChartRows,
  StartingChartError,
  type InCoaAddition,
} from "@/lib/accounting/startingChart";

export interface CreateOrganizationInput {
  name: string;
  subdomain: string;
  organizationType: OrganizationTypeKey;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  ownerPassword: string;
  country?: string;
  state?: string;
  region?: string;
  industry?: string;
  coaAdditions?: InCoaAddition[];
  // Source doc §5, Phase 9 Addendum C Part 1 — both additive and optional so
  // every pre-existing caller (including any that predate this pair of
  // fields) keeps working unchanged.
  taxJurisdiction?: string;
  planKey?: PlanKeyType;
}

export class OrganizationCreateError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "OrganizationCreateError";
  }
}

import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";

function isValidTenantSlug(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(value);
}

/**
 * The fourth, admin-actor-aware organisation creation path (source doc §5).
 * Deliberately not a call into app/api/auth/register — that route is
 * unauthenticated-by-design (public self-service signup) and not an
 * admin-actor-aware entry point (docs/admin/SYSTEM_INVENTORY_DELTA.md §2).
 * Reuses the same underlying seeders that route uses, directly.
 */
export async function createOrganization(
  actor: AdminActor,
  input: CreateOrganizationInput,
): Promise<{ organizationId: string; subdomain: string }> {
  await requireCapability(actor, ADMIN_CAPABILITY.MANAGE_ORGANIZATIONS);
  await connectDB();

  const cleanName = typeof input.name === "string" ? input.name.trim() : "";
  const cleanOwnerName = typeof input.ownerName === "string" ? input.ownerName.trim() : "";
  if (!cleanName) {
    throw new OrganizationCreateError("Organisation name is required.", 400);
  }
  let startingRows: ReturnType<typeof newCompanyChartRows>;
  try {
    startingRows = newCompanyChartRows(input.coaAdditions, NEW_COMPANY_KERNEL_SETTINGS, input.industry);
  } catch (err) {
    if (err instanceof StartingChartError) throw new OrganizationCreateError(err.message, 422);
    throw err;
  }
  if (!cleanOwnerName) {
    throw new OrganizationCreateError("Owner name is required.", 400);
  }

  const subdomain = typeof input.subdomain === "string" ? input.subdomain.trim().toLowerCase() : "";
  if (!isValidTenantSlug(subdomain) || isReservedSubdomain(subdomain)) {
    throw new OrganizationCreateError("Subdomain must be a valid DNS-safe slug and not a reserved name.", 400);
  }
  if (await Organization.findOne({ subdomain })) {
    throw new OrganizationCreateError("This subdomain is already in use.", 409);
  }
  if (!input.ownerEmail || !/^\S+@\S+\.\S+$/.test(input.ownerEmail)) {
    throw new OrganizationCreateError("A valid owner email is required.", 400);
  }
  if (!input.ownerPassword || input.ownerPassword.length < 8) {
    throw new OrganizationCreateError("Owner password must be at least 8 characters.", 400);
  }

  const orgType = await OrganizationType.findOne({ type: input.organizationType }).lean();
  const countryInfo = getCountryInfo(input.country || "India");
  const temporaryOwnerUserId = new Types.ObjectId();

  const organization = await Organization.create({
    name: cleanName,
    subdomain,
    ownerUserId: temporaryOwnerUserId,
    status: ORGANIZATION_STATUS.ONBOARDING,
    organizationType: input.organizationType,
    region: input.region,
    maxUsers: orgType?.defaultConfig.maxUsers,
    aiCallsPerMonth: orgType?.defaultConfig.aiCallsPerMonth,
    settings: {
      themeColor: "#3b82f6",
      timezone: countryInfo.timezone,
      currency: countryInfo.currencyCode,
      country: input.country || "India",
      state: input.state || "",
      industry: input.industry || "",
      enabledModules: orgType?.defaultConfig.enabledModules ?? [],
      taxJurisdiction: input.taxJurisdiction || countryInfo.taxJurisdictionLabel,
      ledger: { v2: { reports: true } }, // D13: new workspaces start on the ledger store
      kernel: NEW_COMPANY_KERNEL_SETTINGS, // COR-20: new workspaces start on core kernel engines
      countryPack: buildInitialCountryPack(input.country),
    },
  });

  let ownerUser;
  try {
    const hashedPassword = await bcrypt.hash(input.ownerPassword, 12);
    ownerUser = await User.create({
      name: cleanOwnerName,
      email: input.ownerEmail.toLowerCase().trim(),
      phone: input.ownerPhone,
      password: hashedPassword,
      role: "admin",
      status: ENTITY_STATUS.ACTIVE,
      tenantId: subdomain,
    });

    organization.ownerUserId = ownerUser._id as Types.ObjectId;
    await organization.save();
  } catch (err) {
    await Organization.findByIdAndDelete(organization._id).catch(() => {});
    throw err;
  }

  // COA-05b: seed the §67.8 starting chart + account roles (base + selected additions).
  let coaSeeded = true;
  try {
    await applyStartingChart({ tenantId: subdomain, createdBy: String(ownerUser._id), rows: startingRows });
  } catch (err) {
    coaSeeded = false;
    console.error("[platform organizations] COA seeding failed for", subdomain, err);
  }

  await appendSubscriptionEvent({
    tenantId: subdomain,
    type: SUBSCRIPTION_EVENT_TYPE.CREATED,
    tier: organization.tier,
  });

  // Source doc §5, Phase 9 Addendum C Part 1: assign the initial plan
  // WITHIN the same creation flow, through the same tested assignPlan()
  // path every later plan change also goes through — so the
  // SubscriptionEvent, the audit record and the OrganizationEntitlement row
  // are all produced identically regardless of whether the plan was picked
  // at creation or later. Falls back to the organisation type's own
  // default when the admin didn't pick one explicitly, so the two
  // configuration systems agree rather than compete. Skipped entirely (not
  // an error) when neither is set — an organisation created with no plan
  // opinion behaves exactly as it always has, via the tier fallback.
  const planKeyToAssign = input.planKey || orgType?.defaultConfig.defaultPlanKey;
  if (planKeyToAssign) {
    try {
      await assignPlan(actor, subdomain, planKeyToAssign, "immediately", "initial plan at organisation creation");
    } catch (err) {
      // A failed plan assignment must never silently leave the tenant in an
      // unmarked half-state (source doc §33: honest failure over a
      // fabricated success, same principle as the COA-seed failure above) —
      // flagged on the organisation itself so it's visible on the list/
      // detail views, not just in a server log.
      await Organization.updateOne({ subdomain }, { $set: { planAssignmentPending: true } });
      console.error("[platform organizations] initial plan assignment failed for", subdomain, err);
    }
  }

  await emitPlatformAuditEvent({
    actor,
    tenantId: subdomain,
    eventCategory: PLATFORM_EVENT_CATEGORY.ORGANISATION,
    eventType: PLATFORM_EVENT_TYPE.ORGANIZATION_CREATED,
    severity: PLATFORM_SEVERITY.INFO,
    entityType: "Organization",
    entityId: String(organization._id),
    newValue: {
      name: organization.name,
      subdomain,
      organizationType: input.organizationType,
      status: ORGANIZATION_STATUS.ONBOARDING,
    },
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    metadata: {
      coaSeeded,
      planKeyRequested: planKeyToAssign ?? null,
      planAssigned: Boolean(planKeyToAssign) && !(await Organization.exists({ subdomain, planAssignmentPending: true })),
    },
  });

  return { organizationId: String(organization._id), subdomain };
}
