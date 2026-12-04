import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import PlatformSubscription, {
  PLATFORM_SUBSCRIPTION_STATUS,
} from "@/models/platform/PlatformSubscription";
import { invalidateEntitlementsCache } from "@/lib/platform/entitlements/resolve";
import { recordBillingEvent } from "./billingEvents";
import {
  PLAN_KEY,
  SUBSCRIPTION_EVENT_TYPE,
  ORGANIZATION_TIER,
  PlanKeyType,
} from "@/lib/constants/statuses";
import { bridgePlanKeyToTier, PLAN_RANKS } from "./checkoutService";
import { graceEndFor } from "./accessWindow";

export interface ScheduledWorkerResult {
  processedDowngrades: number;
  expiredSubscriptions: number;
  errors: string[];
}

/**
 * Idempotent scheduled worker for activating matured plan changes and expiring grace periods.
 * Uses atomic conditional queries so multiple concurrent workers never double-apply transitions.
 */
export async function runScheduledBillingOperations(
  now: Date = new Date(),
): Promise<ScheduledWorkerResult> {
  await connectDB();

  let processedDowngrades = 0;
  let expiredSubscriptions = 0;
  const errors: string[] = [];

  // 1. Process matured plan changes (effectiveFrom <= now)
  try {
    const maturedEntitlements = await OrganizationEntitlement.find({
      "pendingChange.effectiveFrom": { $lte: now },
    }).lean();

    for (const ent of maturedEntitlements) {
      if (!ent.pendingChange) continue;

      const tenantId = ent.tenantId;
      const targetPlanKey = ent.pendingChange.planKey as PlanKeyType;
      const effectiveTime = new Date(ent.pendingChange.effectiveFrom).getTime();

      // Atomic conditional update: matches exact pending plan and effective date
      // Guarantees zero duplicate application in distributed/concurrent environments
      const updated = await OrganizationEntitlement.findOneAndUpdate(
        {
          tenantId,
          "pendingChange.planKey": targetPlanKey,
          "pendingChange.effectiveFrom": ent.pendingChange.effectiveFrom,
        },
        {
          $set: {
            planKey: targetPlanKey,
            effectiveFrom: now,
          },
          $unset: {
            pendingChange: 1,
          },
        },
        { new: true },
      );

      if (updated) {
        processedDowngrades++;

        // Update corresponding active subscription
        await PlatformSubscription.updateOne(
          { tenantId, status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE },
          {
            $set: {
              planKey: targetPlanKey,
              cancelAtPeriodEnd: false,
            },
            $unset: {
              "metadata.pendingPlanKey": 1,
              "metadata.pendingEffectiveFrom": 1,
            },
          },
        );

        const tier = bridgePlanKeyToTier(targetPlanKey);
        if (
          targetPlanKey !== PLAN_KEY.CUSTOM &&
          typeof (Organization as { updateOne?: unknown }).updateOne === "function"
        ) {
          await Organization.updateOne({ subdomain: tenantId }, { $set: { tier } });
        }

        invalidateEntitlementsCache(tenantId);

        const currentRank = PLAN_RANKS[ent.planKey] ?? 0;
        const targetRank = PLAN_RANKS[targetPlanKey] ?? 0;
        const eventType =
          targetRank < currentRank
            ? SUBSCRIPTION_EVENT_TYPE.DOWNGRADED
            : SUBSCRIPTION_EVENT_TYPE.UPGRADED;

        await recordBillingEvent({
          tenantId,
          type: eventType,
          tier,
          amount: 0,
          currency: "INR",
          externalEventId: `scheduled_activation:${tenantId}:${targetPlanKey}:${effectiveTime}`,
          meta: {
            fromPlanKey: ent.planKey,
            toPlanKey: targetPlanKey,
            activatedAt: now.toISOString(),
          },
        });
      }
    }
  } catch (err: any) {
    errors.push(`Error processing matured plan changes: ${err.message || String(err)}`);
  }

  // 2. Paid periods that ended without a renewal: enter grace, then end paid access.
  try {
    const expiredSubs = await PlatformSubscription.find({
      status: { $in: [PLATFORM_SUBSCRIPTION_STATUS.ACTIVE, PLATFORM_SUBSCRIPTION_STATUS.PAST_DUE] },
      $or: [{ currentPeriodEnd: { $lte: now } }, { gracePeriodEndsAt: { $lte: now } }],
    }).lean();

    for (const sub of expiredSubs) {
      const tenantId = sub.tenantId;
      const graceEnd = sub.gracePeriodEndsAt
        ? new Date(sub.gracePeriodEndsAt)
        : graceEndFor(sub.currentPeriodEnd);

      if (!sub.cancelAtPeriodEnd && now < graceEnd) {
        if (sub.status === PLATFORM_SUBSCRIPTION_STATUS.ACTIVE) {
          // Conditional on the same period, so a renewal landing meanwhile wins.
          await PlatformSubscription.updateOne(
            { _id: sub._id, status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE, currentPeriodEnd: sub.currentPeriodEnd },
            { $set: { status: PLATFORM_SUBSCRIPTION_STATUS.PAST_DUE, gracePeriodEndsAt: graceEnd } },
          );
        }
        continue;
      }

      // Atomic conditional update matching the exact state we read
      const updated = await PlatformSubscription.findOneAndUpdate(
        {
          _id: sub._id,
          status: sub.status,
          currentPeriodEnd: sub.currentPeriodEnd,
          gracePeriodEndsAt: sub.gracePeriodEndsAt,
        },
        {
          $set: {
            status: PLATFORM_SUBSCRIPTION_STATUS.CANCELED,
            endedAt: now,
          },
        },
        { new: true },
      );

      if (updated) {
        expiredSubscriptions++;

        // Downgrade entitlement to FREE on final expiration (create row if tenant previously used tier_fallback)
        const updatedEntitlement = await OrganizationEntitlement.findOneAndUpdate(
          { tenantId },
          {
            $set: {
              planKey: PLAN_KEY.FREE,
              effectiveFrom: now,
            },
            $unset: {
              pendingChange: 1,
              paidAccessEndsAt: 1,
            },
          },
        );
        if (!updatedEntitlement && typeof (OrganizationEntitlement as { create?: unknown }).create === "function") {
          await OrganizationEntitlement.create({
            tenantId,
            planKey: PLAN_KEY.FREE,
            effectiveFrom: now,
          }).catch(() => {});
        }
        if (typeof (Organization as { updateOne?: unknown }).updateOne === "function") {
          await Organization.updateOne(
            { subdomain: tenantId },
            { $set: { tier: ORGANIZATION_TIER.STARTER } },
          );
        }

        invalidateEntitlementsCache(tenantId);

        await recordBillingEvent({
          tenantId,
          type: SUBSCRIPTION_EVENT_TYPE.CANCELED,
          tier: ORGANIZATION_TIER.STARTER,
          amount: 0,
          externalEventId: `grace_period_expired:${tenantId}:${sub._id}:${now.getTime()}`,
          meta: {
            previousPlanKey: sub.planKey,
            gracePeriodExpired: true,
            expiredAt: now.toISOString(),
          },
        });
      }
    }
  } catch (err: any) {
    errors.push(`Error processing expired subscriptions: ${err.message || String(err)}`);
  }

  return {
    processedDowngrades,
    expiredSubscriptions,
    errors,
  };
}
