import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import PlatformSubscription, {
  PLATFORM_SUBSCRIPTION_STATUS,
} from "@/models/platform/PlatformSubscription";
import PlatformPayment, { PLATFORM_PAYMENT_STATUS } from "@/models/platform/PlatformPayment";
import { recordBillingEvent } from "./billingEvents";
import { invalidateEntitlementsCache, resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { PLAN_DEFINITIONS } from "@/lib/platform/entitlements/planCatalog";
import {
  BILLING_CYCLE,
  BILLING_CYCLE_VALUES,
  ORGANIZATION_STATUS,
  PLAN_KEY,
  PLAN_KEY_VALUES,
  PLATFORM_ALERT_TYPE,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
  SUBSCRIPTION_EVENT_TYPE,
  SUBSCRIPTION_STATUS,
  type BillingCycle,
  type PlanKeyType,
} from "@/lib/constants/statuses";
import {
  cancelRazorpaySubscription,
  createRazorpaySubscription,
  fetchRazorpayPayment,
  fetchRazorpayPlan,
  RazorpayClientError,
  fetchRazorpaySubscription,
  verifyRazorpayCheckoutSignature,
  type RazorpayPaymentRecord,
  type RazorpaySubscriptionRecord,
} from "./razorpayClient";
import { CheckoutError, PLAN_RANKS, bridgePlanKeyToTier } from "./checkoutService";
import { createOrGetPlatformInvoice } from "./invoiceService";
import { graceEndFor } from "./accessWindow";
import { getApprovedPlanPrice, PlanPricingError } from "./planPricing";
import { emitPlatformAlert } from "@/lib/platform/alerts/emit";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";

export type ApplyResult =
  | { applied: true; tenantId: string; planKey: PlanKeyType; extended: boolean }
  | { applied: false; reason: string };

/**
 * Creates a customer-authorised Razorpay subscription. Fresh purchases are charged on
 * authorisation; a tenant still inside a paid period of the same plan enrols in AutoPay
 * with the first charge at the paid-through date.
 */
export async function createRecurringCheckout(params: {
  tenantId: string;
  planKey: PlanKeyType;
  billingCycle: BillingCycle;
}): Promise<{ subscriptionId: string; keyId: string; firstChargeAt: Date | null }> {
  const { tenantId, planKey, billingCycle } = params;

  const planDef = PLAN_DEFINITIONS[planKey];
  if (!planDef || planDef.isCustom || planKey === PLAN_KEY.FREE) {
    throw new CheckoutError(`Plan "${planKey}" cannot be purchased with AutoPay.`, 400);
  }
  const approved = await getApprovedPlanPrice(planKey, billingCycle).catch((e) => {
    throw e instanceof PlanPricingError ? new CheckoutError(e.message, e.statusCode) : e;
  });
  const planId = approved.razorpayPlanId;
  if (!planId) {
    throw new CheckoutError("AutoPay is not configured for this plan yet.", 503);
  }

  await connectDB();
  const org = await Organization.findOne({ subdomain: tenantId }).lean();
  if (!org) throw new CheckoutError(`Organization "${tenantId}" not found.`, 404);
  if (
    org.status === ORGANIZATION_STATUS.SUSPENDED ||
    org.status === ORGANIZATION_STATUS.ARCHIVED
  ) {
    throw new CheckoutError(
      "This workspace is suspended or archived. Please contact support.",
      403,
    );
  }

  const current = await resolveEntitlements(tenantId);
  if ((PLAN_RANKS[planKey] ?? 0) < (PLAN_RANKS[current.planKey] ?? 0)) {
    throw new CheckoutError(
      `Cannot checkout a downgrade to ${planKey}. Downgrades must be scheduled for period end.`,
      400,
    );
  }

  const sub = await PlatformSubscription.findOne({ tenantId }).lean();
  const now = new Date();
  const paidUntil =
    sub && sub.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED && new Date(sub.currentPeriodEnd) > now
      ? new Date(sub.currentPeriodEnd)
      : null;

  if (paidUntil && sub?.razorpaySubscriptionId && !sub.cancelAtPeriodEnd) {
    throw new CheckoutError(
      "AutoPay is already active. Plan changes on an AutoPay subscription are not supported yet.",
      409,
    );
  }

  let startAt: number | undefined;
  if (paidUntil) {
    if (sub!.planKey !== planKey || sub!.billingCycle !== billingCycle) {
      // Mid-period upgrades keep using the prorated one-time order checkout.
      throw new CheckoutError("Use the one-time upgrade checkout for a mid-period plan change.", 409, {
        code: "ORDER_CHECKOUT_REQUIRED",
      });
    }
    startAt = Math.floor(paidUntil.getTime() / 1000);
  }

  const rzpSub = await createRazorpaySubscription({
    planId,
    totalCount: billingCycle === BILLING_CYCLE.YEARLY ? 10 : 120,
    startAt,
    // razorpayPlanId pins the contract to the plan (and price) approved at creation time.
    notes: { tenantId, planKey, billingCycle, razorpayPlanId: planId },
  }).catch((err) => {
    // Nothing was authorised or charged; surface a clear unavailable state instead of a raw provider error.
    if (err instanceof RazorpayClientError) {
      console.error("Razorpay subscription creation failed:", err.statusCode, err.message);
      throw new CheckoutError("AutoPay is temporarily unavailable from the payment provider. No payment was taken.", 503, {
        code: "AUTOPAY_UNAVAILABLE",
      });
    }
    throw err;
  });

  return {
    subscriptionId: rzpSub.id,
    keyId: process.env.RAZORPAY_KEY_ID || "",
    firstChargeAt: startAt ? new Date(startAt * 1000) : null,
  };
}

/**
 * Recurring amount when an event carries no payment: an existing contract keeps its recorded amount;
 * a new one is priced by its own Razorpay plan (what Razorpay will actually charge).
 */
async function contractAmount(razorpayPlanId: string, existingAmount?: number): Promise<number> {
  if (typeof existingAmount === "number" && existingAmount > 0) return existingAmount;
  const rzpPlan = await fetchRazorpayPlan(razorpayPlanId);
  return rzpPlan.item.amount / 100;
}

/** Browser callback after the customer authorises the subscription in Razorpay Checkout. */
export async function completeRecurringAuthorization(params: {
  tenantId: string;
  razorpayPaymentId: string;
  razorpaySubscriptionId: string;
  razorpaySignature: string;
}): Promise<ApplyResult> {
  const { tenantId, razorpayPaymentId, razorpaySubscriptionId, razorpaySignature } = params;

  // Razorpay signs `${payment_id}|${subscription_id}` for subscription checkouts.
  if (!verifyRazorpayCheckoutSignature(razorpayPaymentId, razorpaySubscriptionId, razorpaySignature)) {
    throw new CheckoutError("Invalid Razorpay subscription signature.", 401);
  }

  const rzpSub = await fetchRazorpaySubscription(razorpaySubscriptionId);
  if (rzpSub.notes?.tenantId !== tenantId) {
    throw new CheckoutError("This subscription belongs to a different workspace.", 403);
  }

  const payment = await fetchRazorpayPayment(razorpayPaymentId);
  const result = await applyRazorpaySubscriptionState(rzpSub, payment.status === "captured" ? payment : undefined);
  if ("reason" in result) {
    throw new CheckoutError(`Subscription could not be activated: ${result.reason}.`, 409);
  }
  return result;
}

/**
 * Applies an authoritative Razorpay subscription state (from a signed webhook or a fetch with
 * our API key). Idempotent: a period already applied is never extended twice, and the tenant
 * comes from our own record of the subscription or the notes our server wrote at creation.
 */
export async function applyRazorpaySubscriptionState(
  rzpSub: RazorpaySubscriptionRecord,
  payment?: RazorpayPaymentRecord,
): Promise<ApplyResult> {
  await connectDB();

  const linked = await PlatformSubscription.findOne({ razorpaySubscriptionId: rzpSub.id }).lean();
  const tenantId = linked?.tenantId ?? rzpSub.notes?.tenantId;
  const planKey = (linked?.planKey ?? rzpSub.notes?.planKey) as PlanKeyType | undefined;
  const billingCycle = (linked?.billingCycle ?? rzpSub.notes?.billingCycle) as BillingCycle | undefined;

  if (
    !tenantId ||
    !planKey ||
    !billingCycle ||
    !(PLAN_KEY_VALUES as readonly string[]).includes(planKey) ||
    !(BILLING_CYCLE_VALUES as readonly string[]).includes(billingCycle)
  ) {
    return { applied: false, reason: "unassociated subscription" };
  }
  // A linked contract keeps its own Razorpay plan (existing subscribers keep their price); a new one
  // must be on the plan our server chose when creating it, else the plan approved for that key now.
  const expectedPlanId = linked
    ? linked.razorpayPlanId ?? rzpSub.plan_id
    : rzpSub.notes?.razorpayPlanId ??
      (await getApprovedPlanPrice(planKey, billingCycle).catch(() => null))?.razorpayPlanId;
  if (expectedPlanId !== rzpSub.plan_id) {
    return { applied: false, reason: "unassociated subscription" };
  }
  if (rzpSub.status !== "active" && rzpSub.status !== "authenticated") {
    return { applied: false, reason: `subscription status is ${rzpSub.status}` };
  }

  const current = linked ?? (await PlatformSubscription.findOne({ tenantId }).lean());
  const periodStart = rzpSub.current_start ? new Date(rzpSub.current_start * 1000) : null;
  const periodEnd = rzpSub.current_end ? new Date(rzpSub.current_end * 1000) : null;

  if (!periodEnd || !periodStart) {
    // Authorised for a future start (AutoPay enrolment): link it, keep the paid-through period.
    if (!current) return { applied: false, reason: "no paid period to enrol" };
    await PlatformSubscription.updateOne(
      { _id: current._id },
      { $set: { razorpaySubscriptionId: rzpSub.id, razorpayPlanId: rzpSub.plan_id, cancelAtPeriodEnd: false } },
    );
    return { applied: true, tenantId, planKey, extended: false };
  }

  // Mandate authentication alone without an active subscription or captured payment must not unlock paid access prematurely.
  if (
    rzpSub.status === "authenticated" &&
    (!payment || payment.status !== "captured") &&
    (!current || current.status === PLATFORM_SUBSCRIPTION_STATUS.CANCELED)
  ) {
    return { applied: false, reason: "awaiting first charge activation" };
  }

  const sameContract = current?.razorpaySubscriptionId === rzpSub.id;
  const alreadyCovered =
    sameContract &&
    current!.status !== PLATFORM_SUBSCRIPTION_STATUS.CANCELED &&
    new Date(current!.currentPeriodEnd).getTime() >= periodEnd.getTime();

  let subscriptionDocId = current?._id ? String(current._id) : undefined;

  if (!alreadyCovered) {
    const updated = await PlatformSubscription.findOneAndUpdate(
      // Optimistic guard: lose the race rather than overwrite a concurrent change.
      current ? { _id: current._id, updatedAt: current.updatedAt } : { tenantId },
      {
        $set: {
          tenantId,
          planKey,
          billingCycle,
          status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
          amount: payment ? payment.amount / 100 : await contractAmount(rzpSub.plan_id, sameContract ? current?.amount : undefined),
          currency: "INR",
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          gracePeriodEndsAt: null,
          endedAt: null,
          razorpaySubscriptionId: rzpSub.id,
          razorpayPlanId: rzpSub.plan_id,
        },
      },
      { upsert: !current, new: true },
    );
    if (!updated) {
      throw new Error(`Concurrent update on subscription for "${tenantId}"; retry.`);
    }
    subscriptionDocId = String(updated._id);

    const entitlementSet: Record<string, unknown> = { tenantId, paidAccessEndsAt: graceEndFor(periodEnd) };
    const entitlementUpdate: Record<string, unknown> = { $set: entitlementSet };
    if (!sameContract || current?.status === PLATFORM_SUBSCRIPTION_STATUS.CANCELED) {
      // New contract: grant its plan. A renewal of the same contract leaves the plan (and any scheduled change) alone.
      entitlementSet.planKey = planKey;
      entitlementUpdate.$unset = { pendingChange: 1 };
    }
    await OrganizationEntitlement.findOneAndUpdate({ tenantId }, entitlementUpdate, { upsert: true });

    if (typeof (Organization as { updateOne?: unknown }).updateOne === "function") {
      await Organization.updateOne(
        { subdomain: tenantId },
        {
          $set: {
            subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
            status: ORGANIZATION_STATUS.ACTIVE,
            isActive: true,
            ...(!sameContract || current?.status === PLATFORM_SUBSCRIPTION_STATUS.CANCELED
              ? { tier: bridgePlanKeyToTier(planKey) }
              : {}),
          },
        },
      );
    }

    invalidateEntitlementsCache(tenantId);

    await recordBillingEvent({
      tenantId,
      type: sameContract ? SUBSCRIPTION_EVENT_TYPE.RENEWED : SUBSCRIPTION_EVENT_TYPE.UPGRADED,
      tier: bridgePlanKeyToTier(planKey),
      amount: payment ? payment.amount / 100 : 0,
      currency: "INR",
      externalEventId: `rzp_sub_period:${rzpSub.id}:${periodEnd.getTime()}`,
      meta: { subscriptionId: rzpSub.id, planKey, paymentId: payment?.id, periodStart, periodEnd },
    });
  }

  if (payment && payment.status === "captured") {
    await PlatformPayment.findOneAndUpdate(
      { razorpayPaymentId: payment.id },
      {
        $setOnInsert: {
          tenantId,
          razorpayPaymentId: payment.id,
          amount: payment.amount / 100,
          amountPaise: payment.amount,
          currency: payment.currency.toUpperCase(),
          method: payment.method || "unknown",
          razorpaySubscriptionId: rzpSub.id,
        },
        // $set (not $setOnInsert): promotes a row the payment.failed webhook recorded first.
        $set: { status: PLATFORM_PAYMENT_STATUS.CAPTURED, capturedAt: new Date(payment.created_at * 1000) },
      },
      { upsert: true },
    );
    try {
      await createOrGetPlatformInvoice({
        tenantId,
        subscriptionId: subscriptionDocId,
        razorpayPaymentId: payment.id,
        razorpayInvoiceId: (payment as { invoice_id?: string }).invoice_id,
        planKey,
        billingCycle,
        amount: payment.amount / 100,
        amountPaise: payment.amount,
        paidAt: new Date(payment.created_at * 1000),
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
      });
    } catch (e) {
      // Payment and access are already durable; a missing invoice is re-attempted on the next delivery.
      console.error("Invoice generation failed for subscription charge:", e);
    }
  }

  return { applied: true, tenantId, planKey, extended: !alreadyCovered };
}

/**
 * A renewal charge failed (Razorpay retries on its own). Moves an active contract to past_due
 * with grace anchored to the paid-through date, so repeated failures never extend it.
 */
export async function markRenewalFailed(razorpaySubscriptionId: string): Promise<ApplyResult> {
  await connectDB();
  const sub = await PlatformSubscription.findOne({ razorpaySubscriptionId }).lean();
  if (!sub) return { applied: false, reason: "unassociated subscription" };

  const gracePeriodEndsAt = graceEndFor(sub.currentPeriodEnd);
  const res = await PlatformSubscription.updateOne(
    { _id: sub._id, status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE },
    { $set: { status: PLATFORM_SUBSCRIPTION_STATUS.PAST_DUE, gracePeriodEndsAt } },
  );
  if (res.modifiedCount > 0) {
    await recordBillingEvent({
      tenantId: sub.tenantId,
      type: SUBSCRIPTION_EVENT_TYPE.PAYMENT_FAILED,
      tier: bridgePlanKeyToTier(sub.planKey),
      externalEventId: `renewal_failed:${razorpaySubscriptionId}:${new Date(sub.currentPeriodEnd).getTime()}`,
      meta: { subscriptionId: razorpaySubscriptionId, planKey: sub.planKey, gracePeriodEndsAt },
    });
    // Once per failed period (the status transition above only succeeds once); never throws.
    await emitPlatformAlert({
      tenantId: sub.tenantId,
      alertType: PLATFORM_ALERT_TYPE.PAYMENT_FAILURE,
      severity: PLATFORM_SEVERITY.WARNING,
      message: `Renewal payment failed for ${sub.tenantId} (${sub.planKey}). Paid access ends ${gracePeriodEndsAt.toISOString().slice(0, 10)} unless a retry succeeds.`,
      metadata: { razorpaySubscriptionId, gracePeriodEndsAt },
    });
  }
  return { applied: true, tenantId: sub.tenantId, planKey: sub.planKey, extended: false };
}

/** Razorpay ended the contract. Access runs to the earlier of the paid-through date and ended_at. */
export async function markRecurringCanceled(rzpSub: RazorpaySubscriptionRecord): Promise<ApplyResult> {
  await connectDB();
  const sub = await PlatformSubscription.findOne({ razorpaySubscriptionId: rzpSub.id }).lean();
  if (!sub) return { applied: false, reason: "unassociated subscription" };

  const periodEnd = new Date(sub.currentPeriodEnd);
  const endedAt = rzpSub.ended_at ? new Date(rzpSub.ended_at * 1000) : new Date();
  const accessEnd = endedAt < periodEnd ? endedAt : periodEnd;

  const res = await PlatformSubscription.updateOne(
    { _id: sub._id, status: { $ne: PLATFORM_SUBSCRIPTION_STATUS.CANCELED } },
    { $set: { status: PLATFORM_SUBSCRIPTION_STATUS.CANCELED, endedAt, canceledAt: sub.canceledAt ?? new Date() } },
  );
  if (res.modifiedCount > 0) {
    await OrganizationEntitlement.updateOne(
      { tenantId: sub.tenantId, planKey: sub.planKey },
      { $set: { paidAccessEndsAt: accessEnd } },
    );
    invalidateEntitlementsCache(sub.tenantId);
    await recordBillingEvent({
      tenantId: sub.tenantId,
      type: SUBSCRIPTION_EVENT_TYPE.CANCELED,
      tier: bridgePlanKeyToTier(sub.planKey),
      externalEventId: `canceled:${rzpSub.id}`,
      meta: { subscriptionId: rzpSub.id, planKey: sub.planKey, endedAt, accessEnd },
    });
  }
  return { applied: true, tenantId: sub.tenantId, planKey: sub.planKey, extended: false };
}

/** Customer cancellation: stop future renewals, keep paid access until the paid-through date. */
export async function cancelRecurringAtPeriodEnd(
  tenantId: string,
  actor: { id: string; role: string } = { id: "unknown", role: "unknown" },
): Promise<{ accessUntil: Date }> {
  await connectDB();
  const sub = await PlatformSubscription.findOne({ tenantId }).lean();
  if (!sub?.razorpaySubscriptionId || sub.status === PLATFORM_SUBSCRIPTION_STATUS.CANCELED) {
    throw new CheckoutError("There is no active AutoPay subscription to cancel.", 400);
  }
  if (sub.cancelAtPeriodEnd) return { accessUntil: new Date(sub.currentPeriodEnd) };

  await cancelRazorpaySubscription(sub.razorpaySubscriptionId, true);
  await PlatformSubscription.updateOne(
    { _id: sub._id },
    { $set: { cancelAtPeriodEnd: true, canceledAt: new Date() } },
  );
  await OrganizationEntitlement.updateOne(
    { tenantId, planKey: sub.planKey },
    { $set: { paidAccessEndsAt: new Date(sub.currentPeriodEnd) } },
  );
  invalidateEntitlementsCache(tenantId);
  await emitPlatformAuditEvent({
    actor,
    actorType: "tenant_user",
    tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SUBSCRIPTION,
    eventType: PLATFORM_EVENT_TYPE.PLAN_CANCELLED,
    severity: PLATFORM_SEVERITY.WARNING,
    entityType: "PlatformSubscription",
    entityId: sub.razorpaySubscriptionId,
    oldValue: { cancelAtPeriodEnd: false },
    newValue: { cancelAtPeriodEnd: true, accessUntil: sub.currentPeriodEnd },
  });
  return { accessUntil: new Date(sub.currentPeriodEnd) };
}
