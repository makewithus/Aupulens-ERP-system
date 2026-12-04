import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import PlatformSubscription, {
  PLATFORM_SUBSCRIPTION_STATUS,
  type IPlatformSubscription,
} from "@/models/platform/PlatformSubscription";
import PlatformPayment, {
  PLATFORM_PAYMENT_STATUS,
} from "@/models/platform/PlatformPayment";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import { recordBillingEvent } from "./billingEvents";
import {
  PLAN_KEY,
  BILLING_CYCLE,
  BILLING_CYCLE_VALUES,
  ORGANIZATION_STATUS,
  SUBSCRIPTION_EVENT_TYPE,
  SUBSCRIPTION_STATUS,
  type PlanKeyType,
  type BillingCycle,
} from "@/lib/constants/statuses";
import { PLAN_DEFINITIONS } from "@/lib/platform/entitlements/planCatalog";
import { invalidateEntitlementsCache, resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { bridgePlanKeyToTier } from "@/lib/platform/entitlements/tierBridge";
import {
  createRazorpayOrder,
  fetchRazorpayOrder,
  verifyPaymentServerSide,
  verifyRazorpayCheckoutSignature,
  RazorpayOrderRecord,
} from "./razorpayClient";
import { createOrGetPlatformInvoice } from "./invoiceService";
import { graceEndFor } from "./accessWindow";
import { getApprovedPlanPrice, PlanPricingError } from "./planPricing";

export class CheckoutError extends Error {
  constructor(
    message: string,
    public statusCode: number = 400,
    public details?: unknown,
  ) {
    super(message);
    this.name = "CheckoutError";
  }
}

export const PLAN_RANKS: Record<string, number> = {
  [PLAN_KEY.FREE]: 0,
  [PLAN_KEY.STARTER]: 1,
  [PLAN_KEY.GROWTH]: 2,
  [PLAN_KEY.PRO]: 3,
  [PLAN_KEY.BUSINESS]: 4,
  [PLAN_KEY.ENTERPRISE]: 5,
};

export { bridgePlanKeyToTier };

export interface PricingCalculationResult {
  catalogPrice: number;
  unusedCredit: number;
  netAmount: number;
  amountPaise: number;
  currency: "INR";
  isProrated: boolean;
}

/**
 * Isolated, testable pricing & proration calculator.
 * Never trusts client prices or currency.
 * Follows agreed rules:
 * - Fresh/Initial checkout: full catalog price for selected billing cycle.
 * - Mid-cycle upgrade on active paid monthly subscription: prorates unused portion of current period.
 * - Annual billing never receives unapproved prorated credit.
 * - Net amount cannot be negative.
 */
export function calculateUpgradeAmount(
  currentSubscription: IPlatformSubscription | null,
  targetPlanKey: PlanKeyType,
  targetBillingCycle: BillingCycle = BILLING_CYCLE.MONTHLY,
  now: Date = new Date(),
  /** Global Admin–approved price (getApprovedPlanPrice); defaults to the code catalogue. */
  approvedPrice?: number,
): PricingCalculationResult {
  const planDef = PLAN_DEFINITIONS[targetPlanKey];
  if (!planDef) {
    throw new CheckoutError(`Unknown plan key: "${targetPlanKey}".`, 400);
  }

  if (planDef.isCustom) {
    throw new CheckoutError(
      "Custom plans cannot be self-checked out. Please contact enterprise sales.",
      400,
    );
  }

  const catalogPrice =
    approvedPrice ??
    (targetBillingCycle === BILLING_CYCLE.YEARLY ? planDef.priceYearly : planDef.priceMonthly);

  if (targetPlanKey === PLAN_KEY.FREE || catalogPrice === 0) {
    return {
      catalogPrice: 0,
      unusedCredit: 0,
      netAmount: 0,
      amountPaise: 0,
      currency: "INR",
      isProrated: false,
    };
  }

  // Proration applies strictly for monthly-to-monthly mid-cycle upgrades on an active paid subscription
  let unusedCredit = 0;
  let isProrated = false;

  if (
    currentSubscription &&
    currentSubscription.status === PLATFORM_SUBSCRIPTION_STATUS.ACTIVE &&
    currentSubscription.billingCycle === BILLING_CYCLE.MONTHLY &&
    targetBillingCycle === BILLING_CYCLE.MONTHLY &&
    currentSubscription.amount > 0 &&
    currentSubscription.currentPeriodStart &&
    currentSubscription.currentPeriodEnd
  ) {
    const startMs = new Date(currentSubscription.currentPeriodStart).getTime();
    const endMs = new Date(currentSubscription.currentPeriodEnd).getTime();
    const nowMs = now.getTime();

    const totalDurationMs = endMs - startMs;

    // Guard against zero, negative, or expired durations
    if (totalDurationMs > 0 && nowMs < endMs) {
      const remainingMs = Math.min(totalDurationMs, Math.max(0, endMs - nowMs));
      const unusedRatio = remainingMs / totalDurationMs;
      // Truncate to whole Rupee and cap at subscription amount and new plan price
      unusedCredit = Math.min(
        catalogPrice,
        Math.min(currentSubscription.amount, Math.floor(currentSubscription.amount * unusedRatio)),
      );
      isProrated = unusedCredit > 0;
    }
  }

  const netAmount = Math.max(0, catalogPrice - unusedCredit);
  const amountPaise = Math.round(netAmount * 100);

  return {
    catalogPrice,
    unusedCredit,
    netAmount,
    amountPaise,
    currency: "INR",
    isProrated,
  };
}

/**
 * Initiates an authenticated checkout order with Razorpay for upgrading a plan.
 */
export async function createCheckoutOrder(params: {
  tenantId: string;
  targetPlanKey: PlanKeyType;
  billingCycle?: BillingCycle;
}): Promise<{
  order: RazorpayOrderRecord;
  pricing: PricingCalculationResult;
  keyId: string;
}> {
  const { tenantId, targetPlanKey, billingCycle = BILLING_CYCLE.MONTHLY } = params;

  await connectDB();

  // Validate tenant exists and is not suspended/archived
  const org = await Organization.findOne({ subdomain: tenantId }).lean();
  if (!org) {
    throw new CheckoutError(`Organization "${tenantId}" not found.`, 404);
  }
  if (
    org.status === ORGANIZATION_STATUS.SUSPENDED ||
    org.status === ORGANIZATION_STATUS.ARCHIVED
  ) {
    throw new CheckoutError(
      "This workspace is suspended or archived. Please contact support.",
      403,
    );
  }
  if (!(BILLING_CYCLE_VALUES as readonly string[]).includes(billingCycle)) {
    throw new CheckoutError(`Invalid billing cycle "${billingCycle}".`, 400);
  }
  if (targetPlanKey === PLAN_KEY.CUSTOM || !(targetPlanKey in PLAN_RANKS)) {
    throw new CheckoutError("Custom plans cannot be self-checked out. Please contact sales.", 400);
  }

  const currentEntitlements = await resolveEntitlements(tenantId);
  if (currentEntitlements.planKey === PLAN_KEY.CUSTOM) {
    throw new CheckoutError("Custom plans are managed by your account team. Please contact support.", 400);
  }
  const currentRank = PLAN_RANKS[currentEntitlements.planKey] ?? 0;
  const targetRank = PLAN_RANKS[targetPlanKey] ?? 0;

  // Retrieve current active subscription if any
  const currentSub = await PlatformSubscription.findOne({
    tenantId,
    status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
  }).lean();

  if (
    currentEntitlements.planKey === targetPlanKey &&
    currentSub &&
    currentSub.billingCycle === billingCycle
  ) {
    throw new CheckoutError(
      `Workspace is already on the ${targetPlanKey} plan (${billingCycle}).`,
      400,
    );
  }

  if (targetRank < currentRank) {
    throw new CheckoutError(
      `Cannot checkout a downgrade to ${targetPlanKey}. Downgrades must be scheduled for period end.`,
      400,
    );
  }

  // A one-time upgrade would desync from the Razorpay subscription that keeps renewing the old plan.
  if (currentSub?.razorpaySubscriptionId && !currentSub.cancelAtPeriodEnd) {
    throw new CheckoutError(
      "Plan changes on an AutoPay subscription are not supported yet. Please contact support.",
      409,
    );
  }

  const approved = await getApprovedPlanPrice(targetPlanKey, billingCycle).catch((e) => {
    throw e instanceof PlanPricingError ? new CheckoutError(e.message, e.statusCode) : e;
  });
  const pricing = calculateUpgradeAmount(
    currentSub as unknown as IPlatformSubscription,
    targetPlanKey,
    billingCycle,
    new Date(),
    approved.price,
  );

  if (pricing.amountPaise <= 0) {
    throw new CheckoutError(
      "Cannot create order for zero-amount checkout. Free plans do not require payment.",
      400,
    );
  }

  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const receipt = `rcpt_${tenantId.slice(0, 8)}_${Date.now().toString(36)}`;

  const order = await createRazorpayOrder({
    amountPaise: pricing.amountPaise,
    currency: pricing.currency,
    receipt,
    notes: {
      tenantId,
      targetPlanKey,
      billingCycle,
      catalogPrice: String(pricing.catalogPrice),
      unusedCredit: String(pricing.unusedCredit),
    },
  });

  return {
    order,
    pricing,
    keyId,
  };
}

/**
 * Server-side payment verification and immediate upgrade activation.
 * Enforces atomic idempotency, partial failure recovery, and replay protection:
 * - Repeated verification for same payment returns existing state without extending dates.
 * - Stale payment cannot overwrite a newer subscription change.
 * - Partial failure recovers safely from original payment timestamp.
 */
export async function completeCheckoutPayment(params: {
  tenantId: string;
  targetPlanKey: PlanKeyType;
  billingCycle: BillingCycle;
  razorpayPaymentId: string;
  razorpayOrderId: string;
  razorpaySignature: string;
}): Promise<{
  success: boolean;
  planKey: PlanKeyType;
  paymentId: string;
  subscriptionId: string;
  isDuplicate?: boolean;
}> {
  const {
    tenantId,
    targetPlanKey,
    billingCycle,
    razorpayPaymentId,
    razorpayOrderId,
    razorpaySignature,
  } = params;

  await connectDB();

  // 1. Verify Razorpay checkout modal HMAC SHA-256 signature
  const signatureValid = verifyRazorpayCheckoutSignature(
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  );
  if (!signatureValid) {
    throw new CheckoutError("Invalid Razorpay payment signature.", 401);
  }

  return applyVerifiedOrderPayment({ tenantId, targetPlanKey, billingCycle, razorpayPaymentId, razorpayOrderId });
}

/**
 * Applies a one-time order payment once its origin is trusted: either the browser's checkout
 * signature was verified, or a signed webhook named an order whose server-written notes give
 * the tenant and plan. The order and payment are always re-checked against Razorpay's API.
 */
export async function applyVerifiedOrderPayment(params: {
  tenantId: string;
  targetPlanKey: PlanKeyType;
  billingCycle: BillingCycle;
  razorpayPaymentId: string;
  razorpayOrderId: string;
}): Promise<{
  success: boolean;
  planKey: PlanKeyType;
  paymentId: string;
  subscriptionId: string;
  isDuplicate?: boolean;
}> {
  const { tenantId, targetPlanKey, billingCycle, razorpayPaymentId, razorpayOrderId } = params;

  await connectDB();

  // 2. Check for idempotent replay or partial failure recovery
  const existingPayment = await PlatformPayment.findOne({ razorpayPaymentId }).lean();
  const currentSub = await PlatformSubscription.findOne({ tenantId }).lean();
  const currentEntitlement = await OrganizationEntitlement.findOne({ tenantId }).lean();

  if (
    existingPayment &&
    (existingPayment.tenantId !== tenantId ||
      (existingPayment.razorpayOrderId && existingPayment.razorpayOrderId !== razorpayOrderId))
  ) {
    throw new CheckoutError("This payment belongs to a different workspace or order.", 400);
  }

  if (existingPayment) {
    const alreadyApplied =
      currentSub?.metadata?.lastUpgradePaymentId === razorpayPaymentId &&
      currentEntitlement?.planKey === targetPlanKey &&
      !currentEntitlement?.pendingChange;

    if (alreadyApplied) {
      // Replay of fully completed checkout: safe acknowledgment without extending dates
      return {
        success: true,
        planKey: currentSub.planKey,
        paymentId: razorpayPaymentId,
        subscriptionId: String(currentSub._id),
        isDuplicate: true,
      };
    }

    // Check if a newer active subscription change occurred after this payment
    const currentSubLive =
      currentSub &&
      currentSub.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED &&
      (!currentSub.currentPeriodEnd ||
        new Date(currentSub.currentPeriodEnd).getTime() >=
          new Date(existingPayment.capturedAt || existingPayment.createdAt || Date.now()).getTime());

    const isStale =
      (currentSub?.metadata?.lastUpgradePaymentId &&
        currentSub.metadata.lastUpgradePaymentId !== razorpayPaymentId &&
        currentSub.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED &&
        currentSub.updatedAt &&
        new Date(currentSub.updatedAt) >= new Date(existingPayment.createdAt)) ||
      (currentSubLive && (PLAN_RANKS[currentSub!.planKey] ?? 0) > (PLAN_RANKS[targetPlanKey] ?? 0));

    if (isStale && currentSub) {
      // Stale payment delivery: cannot overwrite a newer subscription
      return {
        success: true,
        planKey: currentSub.planKey,
        paymentId: razorpayPaymentId,
        subscriptionId: String(currentSub._id),
        isDuplicate: true,
      };
    }

    // Partial failure recovery: payment was recorded, but subscription or entitlements were interrupted.
    // Anchor period to original payment timestamp to prevent granting extra time.
    // If subscription already has dates anchored to this payment, preserve them exactly!
    const paymentTime =
      currentSub?.metadata?.lastUpgradePaymentId === razorpayPaymentId && currentSub.currentPeriodStart
        ? new Date(currentSub.currentPeriodStart)
        : existingPayment.capturedAt || existingPayment.createdAt || new Date();

    const currentPeriodEnd =
      currentSub?.metadata?.lastUpgradePaymentId === razorpayPaymentId && currentSub.currentPeriodEnd
        ? new Date(currentSub.currentPeriodEnd)
        : billingCycle === BILLING_CYCLE.YEARLY
          ? new Date(paymentTime.getTime() + 365 * 24 * 60 * 60 * 1000)
          : new Date(paymentTime.getTime() + 30 * 24 * 60 * 60 * 1000);

    const updatedSub = await PlatformSubscription.findOneAndUpdate(
      { tenantId },
      {
        $set: {
          tenantId,
          planKey: targetPlanKey,
          billingCycle,
          status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
          amount: existingPayment.amount,
          currency: existingPayment.currency,
          currentPeriodStart: paymentTime,
          currentPeriodEnd,
          cancelAtPeriodEnd: false,
          gracePeriodEndsAt: null,
          endedAt: null,
          razorpaySubscriptionId: null,
          razorpayPlanId: null,
          metadata: {
            lastUpgradePaymentId: razorpayPaymentId,
            lastUpgradeOrderId: razorpayOrderId,
          },
        },
      },
      { upsert: true, new: true },
    );

    await OrganizationEntitlement.findOneAndUpdate(
      { tenantId },
      {
        $set: {
          tenantId,
          planKey: targetPlanKey,
          paidAccessEndsAt: graceEndFor(currentPeriodEnd),
        },
        $unset: {
          pendingChange: 1,
        },
      },
      { upsert: true, new: true },
    );

    invalidateEntitlementsCache(tenantId);

    const tier = bridgePlanKeyToTier(targetPlanKey);
    await recordBillingEvent({
      tenantId,
      type: SUBSCRIPTION_EVENT_TYPE.UPGRADED,
      tier,
      amount: existingPayment.amount,
      currency: existingPayment.currency,
      externalEventId: `checkout_upgrade:${razorpayPaymentId}`,
      meta: {
        fromPlanKey: currentSub?.planKey || "none",
        toPlanKey: targetPlanKey,
        billingCycle,
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        recovered: true,
      },
    });

    try {
      await createOrGetPlatformInvoice({
        tenantId,
        paymentId: existingPayment._id ? String(existingPayment._id) : undefined,
        razorpayPaymentId,
        razorpayOrderId,
        subscriptionId: String(updatedSub._id),
        planKey: targetPlanKey,
        billingCycle,
        amount: existingPayment.amount,
        amountPaise: existingPayment.amountPaise || Math.round(existingPayment.amount * 100),
        paidAt: paymentTime,
        billingPeriodStart: paymentTime,
        billingPeriodEnd: currentPeriodEnd,
      });
    } catch (e) {
      // Non-blocking invoice creation: guarantees payment and subscription state remain intact
      console.error("Non-blocking invoice generation error during recovery:", e);
    }

    return {
      success: true,
      planKey: targetPlanKey,
      paymentId: razorpayPaymentId,
      subscriptionId: String(updatedSub._id),
      isDuplicate: true,
    };
  }

  // 3. Normal fresh path: the expected amount is the one our server priced into the order.
  // Re-deriving it here would drift, because prorated credit shrinks by ₹1 every few minutes.
  const order = await fetchRazorpayOrder(razorpayOrderId);
  if (
    order.notes?.tenantId !== tenantId ||
    order.notes?.targetPlanKey !== targetPlanKey ||
    order.notes?.billingCycle !== billingCycle
  ) {
    throw new CheckoutError("Razorpay order does not match this tenant, plan, or billing cycle.", 400);
  }
  // An old order paid after a higher upgrade must not silently downgrade the tenant.
  if ((PLAN_RANKS[currentEntitlement?.planKey as PlanKeyType] ?? 0) > (PLAN_RANKS[targetPlanKey] ?? 0)) {
    throw new CheckoutError(
      `Cannot checkout a downgrade to ${targetPlanKey}. Downgrades must be scheduled for period end.`,
      400,
    );
  }

  const unusedCredit = Number(order.notes.unusedCredit) || 0;
  const pricing: PricingCalculationResult = {
    catalogPrice: Number(order.notes.catalogPrice) || order.amount / 100,
    unusedCredit,
    netAmount: order.amount / 100,
    amountPaise: order.amount,
    currency: "INR",
    isProrated: unusedCredit > 0,
  };

  const { payment } = await verifyPaymentServerSide(
    razorpayPaymentId,
    pricing.amountPaise,
    pricing.currency,
    razorpayOrderId,
  );

  // 4. Calculate period dates anchored to authoritative payment creation timestamp
  const paymentTime = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
  const currentPeriodEnd =
    billingCycle === BILLING_CYCLE.YEARLY
      ? new Date(paymentTime.getTime() + 365 * 24 * 60 * 60 * 1000)
      : new Date(paymentTime.getTime() + 30 * 24 * 60 * 60 * 1000);

  // 5. Atomically record PlatformPayment ledger record with unique index on razorpayPaymentId
  try {
    await PlatformPayment.findOneAndUpdate(
      { razorpayPaymentId },
      {
        $setOnInsert: {
          tenantId,
          razorpayPaymentId,
          razorpayOrderId,
          amount: pricing.netAmount,
          amountPaise: pricing.amountPaise,
          currency: pricing.currency,
          method: payment.method || "card",
          metadata: {
            targetPlanKey,
            billingCycle,
            catalogPrice: pricing.catalogPrice,
            unusedCredit: pricing.unusedCredit,
            isProrated: pricing.isProrated,
          },
        },
        // $set (not $setOnInsert): promotes a row the payment.failed webhook recorded first (late authorization).
        $set: { status: PLATFORM_PAYMENT_STATUS.CAPTURED, capturedAt: paymentTime },
      },
      { upsert: true, new: true },
    );
  } catch (err: any) {
    if (err?.code === 11000 || err?.message?.includes("E11000")) {
      // Concurrent upsert won the race — PlatformPayment was already recorded
    } else {
      throw err;
    }
  }

  // 6. Check if a newer active subscription change occurred concurrently in the database
  const freshSub = await PlatformSubscription.findOne({ tenantId }).lean();
  const freshSubLive =
    freshSub &&
    freshSub.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED &&
    (!freshSub.currentPeriodEnd || new Date(freshSub.currentPeriodEnd).getTime() >= paymentTime.getTime());

  const freshSubIsNewer =
    (freshSub?.metadata?.lastUpgradePaymentId &&
      freshSub.metadata.lastUpgradePaymentId !== razorpayPaymentId &&
      freshSub.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED &&
      freshSub.updatedAt &&
      new Date(freshSub.updatedAt) >= paymentTime) ||
    (freshSubLive && (PLAN_RANKS[freshSub!.planKey] ?? 0) > (PLAN_RANKS[targetPlanKey] ?? 0));

  if (freshSubIsNewer && freshSub) {
    // A newer plan change (e.g. higher-tier upgrade or manual admin assignment) already took effect.
    // The payment is durably recorded in the ledger above, but we must NOT downgrade to stale plan.
    return {
      success: true,
      planKey: freshSub.planKey,
      paymentId: razorpayPaymentId,
      subscriptionId: String(freshSub._id),
      isDuplicate: true,
    };
  }

  // 7. Atomically upsert PlatformSubscription contract (clear stale AutoPay link if switching to one-time)
  const updatedSub = await PlatformSubscription.findOneAndUpdate(
    { tenantId },
    {
      $set: {
        tenantId,
        planKey: targetPlanKey,
        billingCycle,
        status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
        amount: pricing.netAmount,
        currency: pricing.currency,
        currentPeriodStart: paymentTime,
        currentPeriodEnd,
        cancelAtPeriodEnd: false,
        gracePeriodEndsAt: null,
        endedAt: null,
        razorpaySubscriptionId: null,
        razorpayPlanId: null,
        metadata: {
          lastUpgradePaymentId: razorpayPaymentId,
          lastUpgradeOrderId: razorpayOrderId,
        },
      },
    },
    { upsert: true, new: true },
  );

  // 8. Immediately activate OrganizationEntitlement and clear any scheduled change
  await OrganizationEntitlement.findOneAndUpdate(
    { tenantId },
    {
      $set: {
        tenantId,
        planKey: targetPlanKey,
        paidAccessEndsAt: graceEndFor(currentPeriodEnd),
      },
      $unset: {
        pendingChange: 1,
      },
    },
    { upsert: true, new: true },
  );

  const tier = bridgePlanKeyToTier(targetPlanKey);
  if (typeof (Organization as { updateOne?: unknown }).updateOne === "function") {
    await Organization.updateOne(
      { subdomain: tenantId },
      {
        $set: {
          subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
          status: ORGANIZATION_STATUS.ACTIVE,
          isActive: true,
          tier,
        },
      },
    );
  }

  // 9. Invalidate entitlement caches across nodes
  invalidateEntitlementsCache(tenantId);

  // 10. Append idempotent audit SubscriptionEvent
  await recordBillingEvent({
    tenantId,
    type: SUBSCRIPTION_EVENT_TYPE.UPGRADED,
    tier,
    amount: pricing.netAmount,
    currency: pricing.currency,
    externalEventId: `checkout_upgrade:${razorpayPaymentId}`,
    meta: {
      fromPlanKey: currentSub?.planKey || "none",
      toPlanKey: targetPlanKey,
      billingCycle,
      orderId: razorpayOrderId,
      paymentId: razorpayPaymentId,
    },
  });

  // 11. Idempotently generate official platform tax invoice
  try {
    await createOrGetPlatformInvoice({
      tenantId,
      subscriptionId: String(updatedSub._id),
      razorpayPaymentId,
      razorpayOrderId,
      planKey: targetPlanKey,
      billingCycle,
      amount: pricing.netAmount,
      amountPaise: pricing.amountPaise,
      paidAt: paymentTime,
      billingPeriodStart: paymentTime,
      billingPeriodEnd: currentPeriodEnd,
    });
  } catch (e) {
    // Non-blocking invoice creation
    console.error("Non-blocking invoice generation error:", e);
  }

  return {
    success: true,
    planKey: targetPlanKey,
    paymentId: razorpayPaymentId,
    subscriptionId: String(updatedSub._id),
  };
}

/**
 * Schedules a plan downgrade to take effect at the end of the current billing cycle.
 * Current plan access is preserved until effectiveFrom.
 * Uses atomic conditional update to prevent concurrent race conditions.
 */
export async function schedulePlanDowngrade(params: {
  tenantId: string;
  targetPlanKey: PlanKeyType;
}): Promise<{
  success: boolean;
  targetPlanKey: PlanKeyType;
  effectiveFrom: Date;
}> {
  const { tenantId, targetPlanKey } = params;

  await connectDB();

  if (targetPlanKey === PLAN_KEY.CUSTOM || !(targetPlanKey in PLAN_RANKS)) {
    throw new CheckoutError(
      "Custom plans cannot be scheduled through self-serve billing. Please contact support.",
      400,
    );
  }

  const currentEntitlements = await resolveEntitlements(tenantId);
  if (currentEntitlements.planKey === PLAN_KEY.CUSTOM) {
    throw new CheckoutError(
      "Custom plans are managed by your account team. Please contact support.",
      400,
    );
  }
  const currentRank = PLAN_RANKS[currentEntitlements.planKey] ?? 0;
  const targetRank = PLAN_RANKS[targetPlanKey] ?? 0;

  if (targetRank >= currentRank) {
    throw new CheckoutError(
      `Cannot schedule downgrade to ${targetPlanKey}. Target plan must be lower than current plan ${currentEntitlements.planKey}.`,
      400,
    );
  }

  // Find active subscription to anchor effectiveFrom date
  const currentSub = await PlatformSubscription.findOne({
    tenantId,
    status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
  }).lean();

  // Razorpay would keep renewing the old plan; changing the Razorpay plan is not implemented yet.
  if (currentSub?.razorpaySubscriptionId && !currentSub.cancelAtPeriodEnd) {
    throw new CheckoutError(
      "Plan changes on an AutoPay subscription are not supported yet. Please contact support.",
      409,
    );
  }

  let effectiveFrom: Date;
  if (currentSub?.currentPeriodEnd && new Date(currentSub.currentPeriodEnd) > new Date()) {
    effectiveFrom = new Date(currentSub.currentPeriodEnd);
  } else if (currentSub?.trialEnd && new Date(currentSub.trialEnd) > new Date()) {
    effectiveFrom = new Date(currentSub.trialEnd);
  } else {
    // Aligns with established next_billing_cycle in lib/platform/entitlements/assignPlan.ts (1st of next month)
    const now = new Date();
    effectiveFrom = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  }

  // Check for conflicting pending change
  const existingEntitlement = await OrganizationEntitlement.findOne({ tenantId }).lean();
  if (
    existingEntitlement?.pendingChange?.planKey &&
    existingEntitlement.pendingChange.planKey !== targetPlanKey
  ) {
    throw new CheckoutError(
      `A conflicting plan change to "${existingEntitlement.pendingChange.planKey}" is already scheduled. Cancel it before scheduling a new change.`,
      409,
    );
  }

  // Atomically set pendingChange with conditional filter to prevent concurrent race conditions:
  // 1. Matches exact current planKey (ensures tenant plan was not concurrently upgraded)
  // 2. Matches only if no pendingChange exists, or it matches targetPlanKey
  const updatedEntitlement = await OrganizationEntitlement.findOneAndUpdate(
    {
      tenantId,
      planKey: currentEntitlements.planKey,
      $or: [
        { pendingChange: { $exists: false } },
        { pendingChange: null },
        { "pendingChange.planKey": targetPlanKey },
      ],
    },
    {
      $set: {
        pendingChange: {
          planKey: targetPlanKey,
          effectiveFrom,
        },
      },
    },
    { new: true },
  );

  if (!updatedEntitlement) {
    const fresh = await OrganizationEntitlement.findOne({ tenantId }).lean();
    if (fresh?.pendingChange?.planKey && fresh.pendingChange.planKey !== targetPlanKey) {
      throw new CheckoutError(
        `A conflicting plan change to "${fresh.pendingChange.planKey}" is already scheduled. Cancel it before scheduling a new change.`,
        409,
      );
    }
    if (fresh && fresh.planKey !== currentEntitlements.planKey) {
      throw new CheckoutError(
        "The workspace plan was changed concurrently. Please refresh the page and try again.",
        409,
      );
    }
    throw new CheckoutError(
      "The workspace plan was changed concurrently. Please refresh the page and try again.",
      409,
    );
  }

  // Mark subscription as cancel/downgrade at period end
  if (currentSub) {
    await PlatformSubscription.updateOne(
      {
        tenantId,
        status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
        planKey: currentEntitlements.planKey,
      },
      {
        $set: {
          cancelAtPeriodEnd: true,
          "metadata.pendingPlanKey": targetPlanKey,
          "metadata.pendingEffectiveFrom": effectiveFrom,
        },
      },
    );
  }

  invalidateEntitlementsCache(tenantId);

  // Recorded as scheduled, not as a completed downgrade; the worker records DOWNGRADED when it takes effect.
  const tier = bridgePlanKeyToTier(targetPlanKey);
  await recordBillingEvent({
    tenantId,
    type: SUBSCRIPTION_EVENT_TYPE.DOWNGRADE_SCHEDULED,
    tier,
    amount: 0,
    externalEventId: `scheduled_downgrade:${tenantId}:${targetPlanKey}:${effectiveFrom.getTime()}`,
    meta: {
      fromPlanKey: currentEntitlements.planKey,
      toPlanKey: targetPlanKey,
      effectiveFrom: effectiveFrom.toISOString(),
      scheduled: true,
    },
  });

  return {
    success: true,
    targetPlanKey,
    effectiveFrom,
  };
}

/**
 * Cancels a previously scheduled plan change, restoring normal renewal.
 */
export async function cancelScheduledPlanChange(tenantId: string): Promise<{
  success: boolean;
}> {
  await connectDB();

  // Atomically remove pendingChange from OrganizationEntitlement (returns the pre-update document)
  const previous = await OrganizationEntitlement.findOneAndUpdate(
    {
      tenantId,
    },
    {
      $unset: {
        pendingChange: 1,
      },
    },
  );
  const canceledChange = previous?.pendingChange;

  // Restore cancelAtPeriodEnd only on non-AutoPay contracts. Downgrades cannot be scheduled while
  // AutoPay is active, so on an AutoPay contract the flag records a customer cancellation already
  // sent to Razorpay; clearing it would grant three days of grace after paid access ends.
  await PlatformSubscription.updateOne(
    { tenantId, status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE, razorpaySubscriptionId: null },
    {
      $set: {
        cancelAtPeriodEnd: false,
      },
      $unset: {
        "metadata.pendingPlanKey": 1,
        "metadata.pendingEffectiveFrom": 1,
      },
    },
  );
  await PlatformSubscription.updateOne(
    { tenantId, status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE, razorpaySubscriptionId: { $ne: null } },
    { $unset: { "metadata.pendingPlanKey": 1, "metadata.pendingEffectiveFrom": 1 } },
  );

  invalidateEntitlementsCache(tenantId);

  if (canceledChange?.planKey) {
    const effectiveFrom = new Date(canceledChange.effectiveFrom);
    await recordBillingEvent({
      tenantId,
      type: SUBSCRIPTION_EVENT_TYPE.SCHEDULED_CHANGE_CANCELED,
      tier: bridgePlanKeyToTier(canceledChange.planKey),
      amount: 0,
      externalEventId: `scheduled_change_canceled:${tenantId}:${canceledChange.planKey}:${effectiveFrom.getTime()}`,
      meta: { toPlanKey: canceledChange.planKey, effectiveFrom: effectiveFrom.toISOString() },
    });
  }

  return { success: true };
}
