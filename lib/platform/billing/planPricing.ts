import connectDB from "@/lib/db";
import Plan from "@/models/platform/Plan";
import { PLAN_DEFINITIONS } from "@/lib/platform/entitlements/planCatalog";
import { BILLING_CYCLE, type BillingCycle } from "@/lib/constants/statuses";
import { fetchRazorpayPlan } from "./razorpayClient";

export interface ApprovedPlanPrice {
  price: number;
  /** Razorpay plan priced at exactly `price` for AutoPay, or null when AutoPay is not configured. */
  razorpayPlanId: string | null;
  source: "plan" | "catalogue";
}

export class PlanPricingError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message);
    this.name = "PlanPricingError";
  }
}

const catalogueCyclePrice = (planKey: string, cycle: BillingCycle) => {
  const def = PLAN_DEFINITIONS[planKey];
  if (!def) return undefined;
  return cycle === BILLING_CYCLE.YEARLY ? def.priceYearly : def.priceMonthly;
};

// Transitional: env plan IDs (RAZORPAY_PLAN_ID_<PLAN>_<CYCLE>) were created at catalogue prices.
const envRazorpayPlanId = (planKey: string, cycle: string) =>
  process.env[`RAZORPAY_PLAN_ID_${planKey.toUpperCase()}_${cycle.toUpperCase()}`]?.trim() || null;

/**
 * The price a NEW purchase pays: the Global Admin–managed Plan document, falling back to the code
 * catalogue only when no Plan document exists. Existing subscribers are never repriced through this:
 * one-time orders keep their order amount and AutoPay keeps its Razorpay plan.
 */
export async function getApprovedPlanPrice(planKey: string, cycle: BillingCycle): Promise<ApprovedPlanPrice> {
  await connectDB();
  const plan = await Plan.findOne({ key: planKey }).select("priceMonthly priceYearly active razorpayPlanIds").lean();

  if (!plan) {
    const price = catalogueCyclePrice(planKey, cycle);
    if (price === undefined) throw new PlanPricingError(`Unknown plan key: "${planKey}".`);
    return { price, razorpayPlanId: envRazorpayPlanId(planKey, cycle), source: "catalogue" };
  }
  if (plan.active === false) {
    throw new PlanPricingError(`Plan "${planKey}" is not currently offered.`, 409);
  }

  const price = cycle === BILLING_CYCLE.YEARLY ? plan.priceYearly : plan.priceMonthly;
  const storedId = plan.razorpayPlanIds?.[cycle] || null;
  // An env plan ID is only trusted while the price still equals the catalogue price it was made for.
  const razorpayPlanId = storedId ?? (price === catalogueCyclePrice(planKey, cycle) ? envRazorpayPlanId(planKey, cycle) : null);
  return { price, razorpayPlanId, source: "plan" };
}

/** Prices shown to customers, from the same source checkout charges. */
export async function getApprovedPriceList(): Promise<Record<string, { priceMonthly: number; priceYearly: number }>> {
  await connectDB();
  const plans = await Plan.find({}).select("key priceMonthly priceYearly").lean();
  const byKey = new Map(plans.map((p) => [p.key, p]));
  return Object.fromEntries(
    Object.entries(PLAN_DEFINITIONS).map(([key, def]) => {
      const doc = byKey.get(key as never);
      return [key, { priceMonthly: doc?.priceMonthly ?? def.priceMonthly, priceYearly: doc?.priceYearly ?? def.priceYearly }];
    }),
  );
}

/** A Razorpay plan may back a cycle only if Razorpay will charge exactly our price on that cycle. */
export async function assertRazorpayPlanMatchesPrice(planId: string, price: number, cycle: BillingCycle): Promise<void> {
  const rzpPlan = await fetchRazorpayPlan(planId);
  const expectedPeriod = cycle === BILLING_CYCLE.YEARLY ? "yearly" : "monthly";
  if (rzpPlan.period !== expectedPeriod || rzpPlan.interval !== 1) {
    throw new PlanPricingError(`Razorpay plan ${planId} bills ${rzpPlan.interval}× ${rzpPlan.period}, not ${expectedPeriod}.`);
  }
  if (rzpPlan.item.currency?.toUpperCase() !== "INR" || rzpPlan.item.amount !== Math.round(price * 100)) {
    throw new PlanPricingError(
      `Razorpay plan ${planId} charges ${rzpPlan.item.amount / 100} ${rzpPlan.item.currency}, not ₹${price}.`,
    );
  }
}
