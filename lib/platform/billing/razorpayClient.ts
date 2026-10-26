import crypto from "node:crypto";

export interface RazorpayOrderRecord {
  id: string;
  entity: "order";
  amount: number; // in paise
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt?: string;
  status: "created" | "attempted" | "paid";
  notes?: Record<string, string>;
  created_at: number;
}

export interface RazorpayPaymentRecord {
  id: string;
  entity: "payment";
  amount: number; // in paise (e.g. 799900 for 7999.00 INR)
  currency: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  order_id?: string;
  method: string;
  description?: string;
  captured?: boolean;
  notes?: Record<string, string>;
  created_at: number;
}

export interface RazorpaySubscriptionRecord {
  id: string;
  entity: "subscription";
  plan_id: string;
  status: "created" | "authenticated" | "active" | "pending" | "halted" | "cancelled" | "completed" | "expired";
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  quantity: number;
  notes?: Record<string, string>;
  charge_at: number | null;
  total_count: number;
  paid_count: number;
  remaining_count: number;
}

export class RazorpayClientError extends Error {
  constructor(
    message: string,
    public statusCode: number = 500,
    public details?: unknown,
  ) {
    super(message);
    this.name = "RazorpayClientError";
  }
}

// ── In-memory mock registry for deterministic unit and integration testing ─────
let mockPaymentsMap: Map<string, RazorpayPaymentRecord> | null = null;
let mockSubscriptionsMap: Map<string, RazorpaySubscriptionRecord> | null = null;
let mockOrdersMap: Map<string, RazorpayOrderRecord> | null = null;

export function __setMockRazorpayData(
  payments?: RazorpayPaymentRecord[],
  subscriptions?: RazorpaySubscriptionRecord[],
  orders?: RazorpayOrderRecord[],
): void {
  if (payments) {
    mockPaymentsMap = new Map(payments.map((p) => [p.id, p]));
  } else {
    mockPaymentsMap = null;
  }

  if (subscriptions) {
    mockSubscriptionsMap = new Map(subscriptions.map((s) => [s.id, s]));
  } else {
    mockSubscriptionsMap = null;
  }

  if (orders) {
    mockOrdersMap = new Map(orders.map((o) => [o.id, o]));
  } else {
    mockOrdersMap = null;
  }
}

function getCredentials(): { keyId: string; keySecret: string } {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new RazorpayClientError(
      "Razorpay platform credentials are not configured on the server.",
      500,
    );
  }

  // Safety guard: prevent accidental live charges in non-production or unapproved environments
  const isLiveKey = keyId.startsWith("rzp_live_");
  const allowLive = process.env.ALLOW_LIVE_PAYMENTS === "true";
  if (isLiveKey && !allowLive) {
    throw new RazorpayClientError(
      "Live Razorpay credentials (rzp_live_...) are disabled. Set ALLOW_LIVE_PAYMENTS=true only after formal UAT and financial approval.",
      500,
    );
  }

  return { keyId, keySecret };
}

function getAuthHeader(): string {
  const { keyId, keySecret } = getCredentials();
  return "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
}

/**
 * Fetches authoritative payment record directly from Razorpay's API.
 * Never trusts frontend callbacks or client-supplied amounts.
 */
export async function fetchRazorpayPayment(paymentId: string): Promise<RazorpayPaymentRecord> {
  if (!paymentId || !paymentId.trim()) {
    throw new RazorpayClientError("paymentId is required.", 400);
  }

  // Use mock data if explicitly registered for tests
  if (mockPaymentsMap && mockPaymentsMap.has(paymentId)) {
    return mockPaymentsMap.get(paymentId)!;
  }

  const authHeader = getAuthHeader();
  const url = `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to fetch payment "${paymentId}" from Razorpay: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpayPaymentRecord;
}

/**
 * Fetches authoritative subscription contract directly from Razorpay's API.
 */
export async function fetchRazorpaySubscription(
  subscriptionId: string,
): Promise<RazorpaySubscriptionRecord> {
  if (!subscriptionId || !subscriptionId.trim()) {
    throw new RazorpayClientError("subscriptionId is required.", 400);
  }

  // Use mock data if explicitly registered for tests
  if (mockSubscriptionsMap && mockSubscriptionsMap.has(subscriptionId)) {
    return mockSubscriptionsMap.get(subscriptionId)!;
  }

  const authHeader = getAuthHeader();
  const url = `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to fetch subscription "${subscriptionId}" from Razorpay: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpaySubscriptionRecord;
}

/**
 * Creates a recurring subscription contract via Razorpay Subscriptions API.
 * Used for automated recurring renewals (Cards, UPI AutoPay, e-Mandates).
 */
export async function createRazorpaySubscription(params: {
  planId: string;
  totalCount?: number;
  quantity?: number;
  customerNotify?: 0 | 1;
  startAt?: number;
  notes?: Record<string, string>;
}): Promise<RazorpaySubscriptionRecord> {
  const {
    planId,
    totalCount = 120,
    quantity = 1,
    customerNotify = 1,
    startAt,
    notes,
  } = params;

  if (!planId || !planId.trim()) {
    throw new RazorpayClientError("planId is required for subscription creation.", 400);
  }

  // Use mock registry if active for tests
  if (mockSubscriptionsMap) {
    const mockSub: RazorpaySubscriptionRecord = {
      id: `sub_mock_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      entity: "subscription",
      plan_id: planId,
      status: "created",
      current_start: Math.floor(Date.now() / 1000),
      current_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      ended_at: null,
      quantity,
      charge_at: startAt ?? Math.floor(Date.now() / 1000),
      total_count: totalCount,
      paid_count: 0,
      remaining_count: totalCount,
      notes,
    };
    mockSubscriptionsMap.set(mockSub.id, mockSub);
    return mockSub;
  }

  const authHeader = getAuthHeader();
  const url = "https://api.razorpay.com/v1/subscriptions";

  const payload: Record<string, unknown> = {
    plan_id: planId,
    total_count: totalCount,
    quantity,
    customer_notify: customerNotify,
    notes,
  };
  if (startAt) {
    payload.start_at = startAt;
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to create Razorpay subscription: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpaySubscriptionRecord;
}

/**
 * Cancels a subscription contract via Razorpay Subscriptions API.
 * Supports cancelling immediately or at the end of the current billing cycle.
 */
export async function cancelRazorpaySubscription(
  subscriptionId: string,
  cancelAtCycleEnd: boolean = true,
): Promise<RazorpaySubscriptionRecord> {
  if (!subscriptionId || !subscriptionId.trim()) {
    throw new RazorpayClientError("subscriptionId is required for cancellation.", 400);
  }

  // Use mock registry if active for tests
  if (mockSubscriptionsMap && mockSubscriptionsMap.has(subscriptionId)) {
    const existing = mockSubscriptionsMap.get(subscriptionId)!;
    const updated: RazorpaySubscriptionRecord = {
      ...existing,
      status: cancelAtCycleEnd ? "active" : "cancelled",
      ended_at: cancelAtCycleEnd ? existing.current_end : Math.floor(Date.now() / 1000),
    };
    mockSubscriptionsMap.set(subscriptionId, updated);
    return updated;
  }

  const authHeader = getAuthHeader();
  const url = `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      cancel_at_cycle_end: cancelAtCycleEnd ? 1 : 0,
    }),
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to cancel Razorpay subscription "${subscriptionId}": ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpaySubscriptionRecord;
}

/**
 * Server-side payment verification:
 * Confirms payment exists, has status 'captured', and matches expected currency & amount.
 * NEVER activates paid entitlements without this verification passing.
 */
export async function verifyPaymentServerSide(
  paymentId: string,
  expectedAmountPaise: number,
  expectedCurrency: string = "INR",
  expectedOrderId?: string,
  expectedSubscriptionId?: string,
): Promise<{ verified: boolean; payment: RazorpayPaymentRecord }> {
  if (!paymentId || !paymentId.trim()) {
    throw new RazorpayClientError("paymentId is required.", 400);
  }

  if (!Number.isInteger(expectedAmountPaise) || expectedAmountPaise <= 0) {
    throw new RazorpayClientError(
      `Invalid expected amount: ${expectedAmountPaise}. Amount must be a positive integer in paise.`,
      400,
    );
  }

  const payment = await fetchRazorpayPayment(paymentId.trim());

  if (payment.id !== paymentId.trim()) {
    throw new RazorpayClientError(
      `Payment ID mismatch: expected "${paymentId}", received "${payment.id}".`,
      400,
    );
  }

  if (payment.status !== "captured") {
    throw new RazorpayClientError(
      `Payment "${paymentId}" is not captured. Current status: "${payment.status}".`,
      400,
    );
  }

  if (payment.currency.toUpperCase() !== expectedCurrency.toUpperCase()) {
    throw new RazorpayClientError(
      `Currency mismatch for payment "${paymentId}". Expected "${expectedCurrency}", received "${payment.currency}".`,
      400,
    );
  }

  if (payment.amount !== expectedAmountPaise) {
    throw new RazorpayClientError(
      `Amount mismatch for payment "${paymentId}". Expected ${expectedAmountPaise} paise, received ${payment.amount} paise.`,
      400,
    );
  }

  if (expectedOrderId && payment.order_id !== expectedOrderId) {
    throw new RazorpayClientError(
      `Order ID mismatch for payment "${paymentId}". Expected "${expectedOrderId}", received "${payment.order_id || "none"}".`,
      400,
    );
  }

  const paymentSubId = (payment as any).subscription_id || payment.notes?.subscription_id;
  if (expectedSubscriptionId && paymentSubId !== expectedSubscriptionId) {
    throw new RazorpayClientError(
      `Subscription ID mismatch for payment "${paymentId}". Expected "${expectedSubscriptionId}", received "${paymentSubId || "none"}".`,
      400,
    );
  }

  return { verified: true, payment };
}

/**
 * Creates an authoritative Razorpay order for platform SaaS billing.
 * Amount must be a positive integer in paise.
 */
export async function createRazorpayOrder(params: {
  amountPaise: number;
  currency?: string;
  receipt?: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrderRecord> {
  const { amountPaise, currency = "INR", receipt, notes } = params;

  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new RazorpayClientError(
      `Invalid order amount: ${amountPaise}. Must be a positive integer in paise.`,
      400,
    );
  }

  // Use mock data registry if configured for tests
  if (mockOrdersMap) {
    const mockOrder: RazorpayOrderRecord = {
      id: `order_mock_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      entity: "order",
      amount: amountPaise,
      amount_paid: 0,
      amount_due: amountPaise,
      currency: currency.toUpperCase(),
      receipt,
      status: "created",
      notes,
      created_at: Math.floor(Date.now() / 1000),
    };
    mockOrdersMap.set(mockOrder.id, mockOrder);
    return mockOrder;
  }

  const authHeader = getAuthHeader();
  const url = "https://api.razorpay.com/v1/orders";

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: currency.toUpperCase(),
      receipt,
      notes,
    }),
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to create Razorpay order: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpayOrderRecord;
}

export interface RazorpayPlanRecord {
  id: string;
  entity: "plan";
  period: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  item: { amount: number; currency: string; name?: string };
}

let mockPlansMap: Map<string, RazorpayPlanRecord> | null = null;

export function __setMockRazorpayPlans(plans?: RazorpayPlanRecord[]): void {
  mockPlansMap = plans ? new Map(plans.map((p) => [p.id, p])) : null;
}

/** Fetches a Razorpay plan so its fixed amount and period can be checked against our price. */
export async function fetchRazorpayPlan(planId: string): Promise<RazorpayPlanRecord> {
  if (!planId || !planId.trim()) {
    throw new RazorpayClientError("planId is required.", 400);
  }

  if (mockPlansMap) {
    const mockPlan = mockPlansMap.get(planId);
    if (!mockPlan) {
      throw new RazorpayClientError(`Failed to fetch plan "${planId}" from Razorpay: Not Found`, 404);
    }
    return mockPlan;
  }

  const res = await fetch(`https://api.razorpay.com/v1/plans/${encodeURIComponent(planId)}`, {
    method: "GET",
    headers: {
      Authorization: getAuthHeader(),
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to fetch plan "${planId}" from Razorpay: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpayPlanRecord;
}

/**
 * Fetches the authoritative order (amount + server-written notes) from Razorpay's API.
 */
export async function fetchRazorpayOrder(orderId: string): Promise<RazorpayOrderRecord> {
  if (!orderId || !orderId.trim()) {
    throw new RazorpayClientError("orderId is required.", 400);
  }

  if (mockOrdersMap) {
    const mockOrder = mockOrdersMap.get(orderId);
    if (!mockOrder) {
      throw new RazorpayClientError(`Failed to fetch order "${orderId}" from Razorpay: Not Found`, 404);
    }
    return mockOrder;
  }

  const res = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
    method: "GET",
    headers: {
      Authorization: getAuthHeader(),
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}));
    throw new RazorpayClientError(
      `Failed to fetch order "${orderId}" from Razorpay: ${res.statusText}`,
      res.status,
      errorBody,
    );
  }

  return (await res.json()) as RazorpayOrderRecord;
}

/**
 * Verifies Razorpay Checkout modal signature:
 * HMAC SHA-256 of `${orderId}|${paymentId}` using RAZORPAY_KEY_SECRET in constant time.
 */
export function verifyRazorpayCheckoutSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret?: string,
): boolean {
  const keySecret = secret || process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret || !orderId || !paymentId || !signature) {
    return false;
  }

  try {
    const data = `${orderId.trim()}|${paymentId.trim()}`;
    const expected = crypto
      .createHmac("sha256", keySecret.trim())
      .update(data, "utf8")
      .digest("hex");

    const expectedBuf = Buffer.from(expected, "utf8");
    const sigBuf = Buffer.from(signature.trim(), "utf8");

    if (expectedBuf.length !== sigBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuf, sigBuf);
  } catch {
    return false;
  }
}
