import connectDB from "@/lib/db";
import PlatformSubscription, {
  PLATFORM_SUBSCRIPTION_STATUS,
} from "@/models/platform/PlatformSubscription";
import PlatformPayment, {
  PLATFORM_PAYMENT_STATUS,
  IPlatformPayment,
} from "@/models/platform/PlatformPayment";
import { BILLING_CYCLE, PLAN_KEY } from "@/lib/constants/statuses";

export interface AnalyticsFilters {
  tenantId?: string;
  status?: string;
  startDate?: Date;
  endDate?: Date;
  gatewayReference?: string; // razorpayPaymentId or razorpayOrderId
  page?: number;
  limit?: number;
}

export interface PlatformFinancialMetrics {
  mrr: number; // Monthly Recurring Revenue
  arr: number; // Annual Recurring Revenue
  contractedAnnualValue: number; // Projected annual value
  collectedRevenue: number; // Actual collected cash in range
  activeSubscriptionsCount: number;
  activeSubscriptionsByPlan: Record<string, number>;
  collectionSuccessRate: number; // Percentage (e.g. 98.5)
  totalTransactionsCount: number;
  churnCount: number;
  churnRate: number; // Percentage
  payments: IPlatformPayment[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

/**
 * Computes platform-wide financial metrics and returns filtered transaction records.
 * Derives numbers authoritatively from durable PlatformSubscription and PlatformPayment models.
 */
/**
 * Recurring revenue counts only AutoPay contracts (a Razorpay subscription will charge again).
 * One-time order periods and prorated upgrade charges are collected revenue, not recurring.
 */
export function computeRecurringRevenue(
  subscriptions: Array<{ amount?: number; billingCycle?: string; razorpaySubscriptionId?: string | null }>,
): { mrr: number; arr: number; annualValue: number } {
  let mrr = 0;
  let annualValue = 0;
  for (const sub of subscriptions) {
    if (!sub.razorpaySubscriptionId) continue;
    const amount = Number(sub.amount) || 0;
    if (sub.billingCycle === BILLING_CYCLE.YEARLY) {
      mrr += Math.round((amount / 12) * 100) / 100;
      annualValue += amount;
    } else {
      mrr += amount;
      annualValue += amount * 12;
    }
  }
  mrr = Math.round(mrr * 100) / 100;
  return { mrr, arr: Math.round(mrr * 12 * 100) / 100, annualValue };
}

export async function getPlatformFinancialMetrics(
  filters: AnalyticsFilters = {},
): Promise<PlatformFinancialMetrics> {
  await connectDB();

  const now = new Date();
  const rawPage = Number.isFinite(filters.page) ? (filters.page as number) : 1;
  const rawLimit = Number.isFinite(filters.limit) ? (filters.limit as number) : 20;
  const page = Math.max(1, Math.floor(rawPage));
  const limit = Math.min(100, Math.max(1, Math.floor(rawLimit)));
  const skip = (page - 1) * limit;

  // 1. Calculate MRR & ARR from active PlatformSubscription records
  const subQuery: Record<string, unknown> = {
    status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
  };
  if (filters.tenantId) {
    subQuery.tenantId = filters.tenantId;
  }

  const activeSubscriptions = await PlatformSubscription.find(subQuery).lean();

  let mrr = 0;
  let contractedAnnualValue = 0;
  const activeSubscriptionsByPlan: Record<string, number> = {
    [PLAN_KEY.FREE]: 0,
    [PLAN_KEY.STARTER]: 0,
    [PLAN_KEY.GROWTH]: 0,
    [PLAN_KEY.PRO]: 0,
    [PLAN_KEY.BUSINESS]: 0,
    [PLAN_KEY.ENTERPRISE]: 0,
  };

  for (const sub of activeSubscriptions) {
    const plan = sub.planKey || PLAN_KEY.FREE;
    activeSubscriptionsByPlan[plan] = (activeSubscriptionsByPlan[plan] || 0) + 1;
  }

  const recurring = computeRecurringRevenue(activeSubscriptions);
  mrr = recurring.mrr;
  contractedAnnualValue = recurring.annualValue;
  const arr = recurring.arr;

  // 2. Calculate Churn: subscriptions canceled
  const churnQuery: Record<string, unknown> = {
    status: PLATFORM_SUBSCRIPTION_STATUS.CANCELED,
  };
  if (filters.tenantId) churnQuery.tenantId = filters.tenantId;
  if (filters.startDate || filters.endDate) {
    churnQuery.endedAt = {};
    if (filters.startDate) (churnQuery.endedAt as any).$gte = filters.startDate;
    if (filters.endDate) (churnQuery.endedAt as any).$lte = filters.endDate;
  }
  const churnCount = await PlatformSubscription.countDocuments(churnQuery);
  const totalSubCount = activeSubscriptions.length + churnCount;
  const churnRate =
    totalSubCount > 0
      ? Math.round((churnCount / totalSubCount) * 10000) / 100
      : 0;

  // 3. Build Payment Query for Collected Revenue and Transaction History
  const payQuery: Record<string, unknown> = {};
  if (filters.tenantId) {
    payQuery.tenantId = filters.tenantId;
  }
  if (filters.status) {
    payQuery.status = filters.status;
  }
  if (filters.gatewayReference) {
    payQuery.$or = [
      { razorpayPaymentId: filters.gatewayReference },
      { razorpayOrderId: filters.gatewayReference },
    ];
  }
  if (filters.startDate || filters.endDate) {
    payQuery.createdAt = {};
    if (filters.startDate) (payQuery.createdAt as any).$gte = filters.startDate;
    if (filters.endDate) (payQuery.createdAt as any).$lte = filters.endDate;
  }

  // Actual Collected Revenue: sum of captured payments
  const collectedAgg = await PlatformPayment.aggregate([
    {
      $match: {
        ...payQuery,
        status: PLATFORM_PAYMENT_STATUS.CAPTURED,
      },
    },
    {
      $group: {
        _id: null,
        total: { $sum: "$amount" },
      },
    },
  ]);
  const collectedRevenue = collectedAgg.length > 0 ? collectedAgg[0].total : 0;

  // Collection Success Rate
  const [capturedCount, failedCount] = await Promise.all([
    PlatformPayment.countDocuments({
      ...payQuery,
      status: PLATFORM_PAYMENT_STATUS.CAPTURED,
    }),
    PlatformPayment.countDocuments({
      ...payQuery,
      status: PLATFORM_PAYMENT_STATUS.FAILED,
    }),
  ]);
  const totalAttempted = capturedCount + failedCount;
  const collectionSuccessRate =
    totalAttempted > 0
      ? Math.round((capturedCount / totalAttempted) * 10000) / 100
      : 100;

  // Paginated payments list
  const totalTransactionsCount = await PlatformPayment.countDocuments(payQuery);
  const payments = await PlatformPayment.find(payQuery)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);

  return {
    mrr,
    arr,
    contractedAnnualValue,
    collectedRevenue,
    activeSubscriptionsCount: activeSubscriptions.length,
    activeSubscriptionsByPlan,
    collectionSuccessRate,
    totalTransactionsCount,
    churnCount,
    churnRate,
    payments,
    pagination: {
      page,
      limit,
      total: totalTransactionsCount,
      totalPages: Math.ceil(totalTransactionsCount / limit),
    },
  };
}
