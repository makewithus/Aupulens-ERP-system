import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import bcrypt from "bcryptjs";
import {
  ENTITY_STATUS,
  ORGANIZATION_STATUS,
  ORGANIZATION_TIER_VALUES,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
  SUBSCRIPTION_EVENT_TYPE,
  SUBSCRIPTION_STATUS,
  SUBSCRIPTION_STATUS_VALUES,
} from "@/lib/constants/statuses";
import { appendSubscriptionEvent } from "@/lib/billing/appendSubscriptionEvent";
import { bridgeTierToPlanKey, invalidateEntitlementsCache } from "@/lib/platform/entitlements/resolve";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { requireMasterAdminSession } from "@/lib/tenant/masterAdminAuth";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const authResult = await requireMasterAdminSession(req);
    if (authResult.errorResponse) return authResult.errorResponse;
    const actor = authResult.actor!;

    const { id } = await params;
    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid organization ID" }, { status: 400 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const {
      name,
      ownerEmail,
      ownerPhone,
      ownerPassword,
      isActive,
      subscriptionStatus,
      tier,
    } = body as Record<string, unknown>;

    if (tier !== undefined && (typeof tier !== "string" || !ORGANIZATION_TIER_VALUES.includes(tier as any))) {
      return NextResponse.json({ error: "Invalid tier" }, { status: 400 });
    }
    if (
      subscriptionStatus !== undefined &&
      (typeof subscriptionStatus !== "string" || !SUBSCRIPTION_STATUS_VALUES.includes(subscriptionStatus as any))
    ) {
      return NextResponse.json({ error: "Invalid subscriptionStatus" }, { status: 400 });
    }
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return NextResponse.json({ error: "isActive must be a boolean" }, { status: 400 });
    }
    if (name !== undefined && (typeof name !== "string" || !name.trim())) {
      return NextResponse.json({ error: "Organization name cannot be empty" }, { status: 400 });
    }
    if (ownerEmail !== undefined && (typeof ownerEmail !== "string" || !EMAIL_PATTERN.test(ownerEmail.trim()))) {
      return NextResponse.json({ error: "Invalid ownerEmail format" }, { status: 400 });
    }
    if (ownerPassword !== undefined && ownerPassword !== "") {
      if (typeof ownerPassword !== "string" || ownerPassword.length < 8) {
        return NextResponse.json({ error: "ownerPassword must be at least 8 characters" }, { status: 400 });
      }
    }

    await connectDB();

    const organization = await Organization.findById(id);
    if (!organization) {
      return NextResponse.json(
        { error: "Organization not found" },
        { status: 404 },
      );
    }

    const previousState = {
      name: organization.name,
      isActive: organization.isActive,
      status: organization.status,
      subscriptionStatus: organization.subscriptionStatus,
      tier: organization.tier,
    };

    if (typeof name === "string") organization.name = name.trim();

    if (typeof subscriptionStatus === "string") {
      organization.subscriptionStatus = subscriptionStatus as typeof organization.subscriptionStatus;
      if (subscriptionStatus === SUBSCRIPTION_STATUS.SUSPENDED) {
        organization.isActive = false;
        organization.status = ORGANIZATION_STATUS.SUSPENDED;
      } else if (subscriptionStatus === SUBSCRIPTION_STATUS.CANCELLED) {
        organization.isActive = false;
        organization.status = ORGANIZATION_STATUS.CANCELLED;
      }
    }

    if (typeof isActive === "boolean") {
      organization.isActive = isActive;
      if (!isActive && subscriptionStatus === undefined) {
        organization.status = ORGANIZATION_STATUS.SUSPENDED;
      } else if (isActive && subscriptionStatus === undefined) {
        organization.status = ORGANIZATION_STATUS.ACTIVE;
        if (
          organization.subscriptionStatus === SUBSCRIPTION_STATUS.SUSPENDED ||
          organization.subscriptionStatus === SUBSCRIPTION_STATUS.CANCELLED
        ) {
          organization.subscriptionStatus = SUBSCRIPTION_STATUS.ACTIVE;
        }
      }
    }

    // Real tier-change event — synced with OrganizationEntitlement so
    // /platform and tenant moduleGate observe the updated plan immediately.
    const previousTier = organization.tier;
    if (typeof tier === "string" && tier !== previousTier) {
      organization.tier = tier as typeof organization.tier;
      const mappedPlanKey = bridgeTierToPlanKey(tier);
      const now = new Date();
      await OrganizationEntitlement.findOneAndUpdate(
        { tenantId: organization.subdomain },
        {
          $set: {
            planKey: mappedPlanKey,
            assignedAt: now,
            effectiveFrom: now,
          },
          $unset: { pendingChange: "" },
        },
        { upsert: true },
      );
      const prevRank = ORGANIZATION_TIER_VALUES.indexOf(previousTier);
      const newRank = ORGANIZATION_TIER_VALUES.indexOf(tier as typeof organization.tier);
      await appendSubscriptionEvent({
        tenantId: organization.subdomain,
        type: newRank > prevRank ? SUBSCRIPTION_EVENT_TYPE.UPGRADED : SUBSCRIPTION_EVENT_TYPE.DOWNGRADED,
        tier: tier as typeof organization.tier,
        meta: { previousTier, changedBy: actor.id },
      });
    }

    await organization.save();
    invalidateEntitlementsCache(organization.subdomain);

    if (organization.ownerUserId && (ownerEmail || ownerPhone || ownerPassword)) {
      const ownerUser = await User.findById(organization.ownerUserId);
      if (ownerUser) {
        if (typeof ownerEmail === "string") ownerUser.email = ownerEmail.trim().toLowerCase();
        if (typeof ownerPhone === "string" && ownerPhone.trim()) ownerUser.phone = ownerPhone.trim();
        if (typeof ownerPassword === "string" && ownerPassword.length >= 8) {
          ownerUser.password = await bcrypt.hash(ownerPassword, 12);
        }
        await ownerUser.save();
      }
    }

    const statusChanged =
      previousState.isActive !== organization.isActive ||
      previousState.status !== organization.status ||
      previousState.subscriptionStatus !== organization.subscriptionStatus;

    await emitPlatformAuditEvent({
      actor,
      tenantId: organization.subdomain,
      eventCategory: PLATFORM_EVENT_CATEGORY.ORGANISATION,
      eventType: statusChanged
        ? PLATFORM_EVENT_TYPE.ORGANIZATION_STATUS_CHANGED
        : PLATFORM_EVENT_TYPE.ORGANIZATION_UPDATED,
      severity: statusChanged ? PLATFORM_SEVERITY.WARNING : PLATFORM_SEVERITY.INFO,
      entityType: "Organization",
      entityId: String(organization._id),
      oldValue: previousState,
      newValue: {
        name: organization.name,
        isActive: organization.isActive,
        status: organization.status,
        subscriptionStatus: organization.subscriptionStatus,
        tier: organization.tier,
      },
      ipAddress: actor.ip,
      userAgent: actor.userAgent,
      metadata: { source: "master_admin" },
    });

    return NextResponse.json(
      { message: "Tenant updated successfully" },
      { status: 200 },
    );
  } catch (error: unknown) {
    console.error("Update tenant error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const authResult = await requireMasterAdminSession(req);
    if (authResult.errorResponse) return authResult.errorResponse;
    const actor = authResult.actor!;

    const { id } = await params;
    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid organization ID" }, { status: 400 });
    }

    await connectDB();

    const organization = await Organization.findById(id);
    if (!organization) {
      return NextResponse.json(
        { error: "Organization not found" },
        { status: 404 },
      );
    }

    const previousState = {
      isActive: organization.isActive,
      status: organization.status,
      subscriptionStatus: organization.subscriptionStatus,
    };

    // Archive instead of hard-deleting Organization/User rows: preserves
    // subdomain reservation, financial/audit references, and prevents orphaned
    // tenant business records from leaking to a future signup.
    organization.status = ORGANIZATION_STATUS.ARCHIVED;
    organization.isActive = false;
    organization.subscriptionStatus = SUBSCRIPTION_STATUS.CANCELLED;
    await organization.save();

    await User.updateMany(
      { tenantId: organization.subdomain },
      { $set: { status: ENTITY_STATUS.INACTIVE } },
    );
    invalidateEntitlementsCache(organization.subdomain);

    await emitPlatformAuditEvent({
      actor,
      tenantId: organization.subdomain,
      eventCategory: PLATFORM_EVENT_CATEGORY.ORGANISATION,
      eventType: PLATFORM_EVENT_TYPE.ORGANIZATION_STATUS_CHANGED,
      severity: PLATFORM_SEVERITY.WARNING,
      entityType: "Organization",
      entityId: String(organization._id),
      oldValue: previousState,
      newValue: {
        isActive: organization.isActive,
        status: organization.status,
        subscriptionStatus: organization.subscriptionStatus,
      },
      ipAddress: actor.ip,
      userAgent: actor.userAgent,
      metadata: { source: "master_admin", archivedInsteadOfHardDelete: true },
    });

    return NextResponse.json(
      { message: "Tenant archived and deactivated successfully" },
      { status: 200 },
    );
  } catch (error: unknown) {
    console.error("Delete tenant error:", error);
    return NextResponse.json(
      { error: (error as Error).message || "Something went wrong" },
      { status: 500 },
    );
  }
}
