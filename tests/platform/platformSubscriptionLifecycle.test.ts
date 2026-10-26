import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { PLAN_KEY, BILLING_CYCLE } from "@/lib/constants/statuses";
import {
  __setMockRazorpayData,
  __setMockRazorpayPlans,
  type RazorpaySubscriptionRecord,
} from "@/lib/platform/billing/razorpayClient";

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 3 * DAY;

const {
  mockSubFindOne,
  mockSubFind,
  mockSubFindOneAndUpdate,
  mockSubUpdateOne,
  mockEntFind,
  mockEntFindOneAndUpdate,
  mockEntUpdateOne,
  mockPayFindOneAndUpdate,
  mockOrgFindOne,
  mockAppendEvent,
  mockInvalidate,
  mockResolve,
  mockCreateInvoice,
  mockEmitAlert,
  mockEmitAudit,
} = vi.hoisted(() => ({
  mockSubFindOne: vi.fn(),
  mockSubFind: vi.fn(),
  mockSubFindOneAndUpdate: vi.fn(),
  mockSubUpdateOne: vi.fn(),
  mockEntFind: vi.fn(),
  mockEntFindOneAndUpdate: vi.fn(),
  mockEntUpdateOne: vi.fn(),
  mockPayFindOneAndUpdate: vi.fn(),
  mockOrgFindOne: vi.fn(),
  mockAppendEvent: vi.fn(),
  mockInvalidate: vi.fn(),
  mockResolve: vi.fn(),
  mockCreateInvoice: vi.fn(),
  mockEmitAlert: vi.fn(),
  mockEmitAudit: vi.fn(),
}));

// Admin-managed Plan documents; tests set planStore.docs (default: none, i.e. catalogue prices).
const planStore = vi.hoisted(() => ({ docs: [] as Array<Record<string, any>> }));
vi.mock("@/models/platform/Plan", () => {
  const chain = (v: unknown) => ({ select: () => ({ lean: async () => v }), lean: async () => v });
  return {
    default: {
      findOne: (q: { key: string }) => chain(planStore.docs.find((d) => d.key === q.key) ?? null),
      find: () => chain(planStore.docs),
    },
  };
});
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: { ACTIVE: "active", PAST_DUE: "past_due", CANCELED: "canceled" },
  default: {
    findOne: mockSubFindOne,
    find: mockSubFind,
    findOneAndUpdate: mockSubFindOneAndUpdate,
    updateOne: mockSubUpdateOne,
  },
}));
vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: { find: mockEntFind, findOneAndUpdate: mockEntFindOneAndUpdate, updateOne: mockEntUpdateOne },
}));
vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: { CAPTURED: "captured", FAILED: "failed" },
  default: { findOneAndUpdate: mockPayFindOneAndUpdate },
}));
vi.mock("@/models/admin/Organization", () => ({ default: { findOne: mockOrgFindOne } }));
vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({ appendSubscriptionEvent: mockAppendEvent }));
vi.mock("@/lib/platform/entitlements/resolve", () => ({
  invalidateEntitlementsCache: mockInvalidate,
  resolveEntitlements: mockResolve,
}));
vi.mock("@/lib/platform/billing/invoiceService", () => ({ createOrGetPlatformInvoice: mockCreateInvoice }));
vi.mock("@/lib/platform/alerts/emit", () => ({ emitPlatformAlert: mockEmitAlert }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockEmitAudit }));

import {
  applyRazorpaySubscriptionState,
  cancelRecurringAtPeriodEnd,
  completeRecurringAuthorization,
  createRecurringCheckout,
  markRecurringCanceled,
  markRenewalFailed,
} from "@/lib/platform/billing/recurringService";
import { runScheduledBillingOperations } from "@/lib/platform/billing/scheduledWorker";

const lean = (value: unknown) => ({ lean: vi.fn().mockResolvedValue(value) });
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

function rzpSub(overrides: Partial<RazorpaySubscriptionRecord> = {}): RazorpaySubscriptionRecord {
  return {
    id: "sub_rzp_1",
    entity: "subscription",
    plan_id: "plan_pro_monthly",
    status: "active",
    current_start: null,
    current_end: null,
    ended_at: null,
    quantity: 1,
    notes: { tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY },
    charge_at: null,
    total_count: 120,
    paid_count: 1,
    remaining_count: 119,
    ...overrides,
  };
}

const periodStart = new Date("2026-11-01T00:00:00Z");
const periodEnd = new Date("2026-12-01T00:00:00Z");
const nextEnd = new Date("2026-12-31T00:00:00Z");

const capturedPayment = {
  id: "pay_charge_1",
  entity: "payment" as const,
  amount: 799900,
  currency: "INR",
  status: "captured" as const,
  method: "card",
  created_at: sec(periodStart),
};

/** findOne router: by razorpaySubscriptionId (linked contract) or by tenantId (current record). */
function subscriptionsAre(linked: unknown, byTenant: unknown = linked) {
  mockSubFindOne.mockImplementation((q: Record<string, unknown>) =>
    lean("razorpaySubscriptionId" in q ? linked : byTenant),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSubFindOne.mockReset();
  __setMockRazorpayData([], [], []);
  process.env.RAZORPAY_KEY_ID = "rzp_test_key";
  process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
  process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY = "plan_pro_monthly";
  mockSubFindOneAndUpdate.mockResolvedValue({ _id: "sub_doc_1" });
  mockSubUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  mockEntUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  mockOrgFindOne.mockReturnValue(lean({ subdomain: "acme-corp" }));
  mockResolve.mockResolvedValue({ planKey: PLAN_KEY.PRO });
});

describe("Razorpay subscription lifecycle", () => {
  it("first charge on a new contract grants the plan, paid through period end + grace, with payment and invoice", async () => {
    const oneTime = {
      _id: "sub_doc_1",
      tenantId: "acme-corp",
      planKey: PLAN_KEY.STARTER,
      status: "active",
      currentPeriodEnd: periodStart,
      updatedAt: new Date("2026-10-01"),
    };
    subscriptionsAre(null, oneTime);

    const result = await applyRazorpaySubscriptionState(
      rzpSub({ current_start: sec(periodStart), current_end: sec(periodEnd) }),
      capturedPayment,
    );

    expect(result).toMatchObject({ applied: true, tenantId: "acme-corp", extended: true });
    expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "sub_doc_1", updatedAt: oneTime.updatedAt },
      expect.objectContaining({
        $set: expect.objectContaining({ status: "active", currentPeriodEnd: periodEnd, razorpaySubscriptionId: "sub_rzp_1" }),
      }),
      expect.anything(),
    );
    expect(mockEntFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "acme-corp" },
      {
        $set: { tenantId: "acme-corp", planKey: PLAN_KEY.PRO, paidAccessEndsAt: new Date(periodEnd.getTime() + GRACE) },
        $unset: { pendingChange: 1 },
      },
      { upsert: true },
    );
    expect(mockPayFindOneAndUpdate).toHaveBeenCalledWith(
      { razorpayPaymentId: "pay_charge_1" },
      expect.objectContaining({ $setOnInsert: expect.objectContaining({ tenantId: "acme-corp", amount: 7999 }) }),
      { upsert: true },
    );
    expect(mockCreateInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ razorpayPaymentId: "pay_charge_1", billingPeriodStart: periodStart, billingPeriodEnd: periodEnd }),
    );
  });

  it("a renewal of the same contract extends to the new period end without touching the plan", async () => {
    subscriptionsAre({
      _id: "sub_doc_1",
      tenantId: "acme-corp",
      planKey: PLAN_KEY.PRO,
      billingCycle: BILLING_CYCLE.MONTHLY,
      status: "past_due",
      razorpaySubscriptionId: "sub_rzp_1",
      currentPeriodEnd: periodEnd,
      updatedAt: new Date("2026-12-01"),
    });

    await applyRazorpaySubscriptionState(
      rzpSub({ current_start: sec(periodEnd), current_end: sec(nextEnd), notes: {} }),
      { ...capturedPayment, id: "pay_renewal_2" },
    );

    expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "active", currentPeriodEnd: nextEnd, gracePeriodEndsAt: null }),
      }),
      expect.anything(),
    );
    expect(mockEntFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "acme-corp" },
      { $set: { tenantId: "acme-corp", paidAccessEndsAt: new Date(nextEnd.getTime() + GRACE) } },
      { upsert: true },
    );
    expect(mockAppendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "renewed" }));
  });

  it("a duplicate or stale charge event never extends access twice", async () => {
    subscriptionsAre({
      _id: "sub_doc_1",
      tenantId: "acme-corp",
      planKey: PLAN_KEY.PRO,
      billingCycle: BILLING_CYCLE.MONTHLY,
      status: "active",
      razorpaySubscriptionId: "sub_rzp_1",
      currentPeriodEnd: nextEnd,
    });

    const result = await applyRazorpaySubscriptionState(
      rzpSub({ current_start: sec(periodEnd), current_end: sec(nextEnd) }),
      { ...capturedPayment, id: "pay_renewal_2" },
    );

    expect(result).toMatchObject({ applied: true, extended: false });
    expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockEntFindOneAndUpdate).not.toHaveBeenCalled();
    // Ledger write stays an idempotent $setOnInsert keyed by payment id.
    expect(mockPayFindOneAndUpdate).toHaveBeenCalledWith(
      { razorpayPaymentId: "pay_renewal_2" },
      expect.objectContaining({ $setOnInsert: expect.any(Object) }),
      { upsert: true },
    );
  });

  it("an unassociated subscription (unknown contract, plan not ours) grants nothing", async () => {
    subscriptionsAre(null, null);

    const foreignPlan = await applyRazorpaySubscriptionState(
      rzpSub({ plan_id: "plan_someone_else", current_start: sec(periodStart), current_end: sec(periodEnd) }),
      capturedPayment,
    );
    const noNotes = await applyRazorpaySubscriptionState(
      rzpSub({ notes: {}, current_start: sec(periodStart), current_end: sec(periodEnd) }),
      capturedPayment,
    );

    expect(foreignPlan).toMatchObject({ applied: false });
    expect(noNotes).toMatchObject({ applied: false });
    expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockEntFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockPayFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("a failed renewal starts grace anchored to the paid-through date, and repeated failures do not extend it", async () => {
    subscriptionsAre({ _id: "sub_doc_1", tenantId: "acme-corp", planKey: PLAN_KEY.PRO, currentPeriodEnd: periodEnd });
    mockSubUpdateOne.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 0 });

    await markRenewalFailed("sub_rzp_1");
    await markRenewalFailed("sub_rzp_1");

    expect(mockSubUpdateOne).toHaveBeenCalledWith(
      { _id: "sub_doc_1", status: "active" },
      { $set: { status: "past_due", gracePeriodEndsAt: new Date(periodEnd.getTime() + GRACE) } },
    );
    expect(mockAppendEvent).toHaveBeenCalledTimes(1);
    // Global Admin is alerted once per failed period, not once per retry.
    expect(mockEmitAlert).toHaveBeenCalledTimes(1);
    expect(mockEmitAlert).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "acme-corp", alertType: "payment_failure", severity: "warning" }),
    );
  });

  it("billing lifecycle events are audited only when newly recorded (replays are not re-audited)", async () => {
    subscriptionsAre({ _id: "sub_doc_1", tenantId: "acme-corp", planKey: PLAN_KEY.PRO, currentPeriodEnd: periodEnd });
    mockAppendEvent.mockResolvedValueOnce(true);
    await markRenewalFailed("sub_rzp_1");
    expect(mockEmitAudit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "acme-corp", eventCategory: "subscription", eventType: "payment_failed" }),
    );

    mockEmitAudit.mockClear();
    mockAppendEvent.mockResolvedValueOnce(false); // idempotent duplicate
    await markRenewalFailed("sub_rzp_1");
    expect(mockEmitAudit).not.toHaveBeenCalled();
  });

  it("customer cancellation stops renewals at Razorpay and keeps access until the paid-through date", async () => {
    __setMockRazorpayData([], [rzpSub({ current_start: sec(periodStart), current_end: sec(periodEnd) })], []);
    subscriptionsAre(null, {
      _id: "sub_doc_1",
      tenantId: "acme-corp",
      planKey: PLAN_KEY.PRO,
      status: "active",
      razorpaySubscriptionId: "sub_rzp_1",
      currentPeriodEnd: periodEnd,
    });

    const result = await cancelRecurringAtPeriodEnd("acme-corp");

    expect(result.accessUntil).toEqual(periodEnd);
    expect(mockSubUpdateOne).toHaveBeenCalledWith(
      { _id: "sub_doc_1" },
      { $set: expect.objectContaining({ cancelAtPeriodEnd: true }) },
    );
    expect(mockEntUpdateOne).toHaveBeenCalledWith(
      { tenantId: "acme-corp", planKey: PLAN_KEY.PRO },
      { $set: { paidAccessEndsAt: periodEnd } },
    );
    expect(mockEmitAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actorType: "tenant_user", eventType: "plan_cancelled", tenantId: "acme-corp" }),
    );
  });

  it("subscription.cancelled never grants access beyond the paid-through date", async () => {
    subscriptionsAre({ _id: "sub_doc_1", tenantId: "acme-corp", planKey: PLAN_KEY.PRO, currentPeriodEnd: periodEnd });

    await markRecurringCanceled(rzpSub({ status: "cancelled", ended_at: sec(nextEnd) }));

    expect(mockEntUpdateOne).toHaveBeenCalledWith(
      { tenantId: "acme-corp", planKey: PLAN_KEY.PRO },
      { $set: { paidAccessEndsAt: periodEnd } },
    );
  });

  it("browser verification rejects a subscription created for another workspace", async () => {
    __setMockRazorpayData([], [rzpSub({ notes: { tenantId: "other-tenant", planKey: PLAN_KEY.PRO, billingCycle: "monthly" } })], []);
    const signature = crypto.createHmac("sha256", "rzp_test_secret").update("pay_x|sub_rzp_1").digest("hex");

    await expect(
      completeRecurringAuthorization({
        tenantId: "acme-corp",
        razorpayPaymentId: "pay_x",
        razorpaySubscriptionId: "sub_rzp_1",
        razorpaySignature: signature,
      }),
    ).rejects.toThrow(/different workspace/);
    expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("admin-managed pricing and AutoPay contracts", () => {
  afterEach(() => {
    planStore.docs = [];
    __setMockRazorpayPlans(undefined);
  });

  it("an existing AutoPay subscriber renews on their own plan and amount after the admin changes the price", async () => {
    planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 8999, priceYearly: 89990, active: true, razorpayPlanIds: { monthly: "plan_pro_new" } }];
    subscriptionsAre({
      _id: "sub_doc_1",
      tenantId: "acme-corp",
      planKey: PLAN_KEY.PRO,
      billingCycle: BILLING_CYCLE.MONTHLY,
      status: "active",
      amount: 7999,
      razorpaySubscriptionId: "sub_rzp_1",
      razorpayPlanId: "plan_pro_monthly",
      currentPeriodEnd: periodEnd,
      updatedAt: new Date("2026-12-01"),
    });

    const result = await applyRazorpaySubscriptionState(
      rzpSub({ plan_id: "plan_pro_monthly", current_start: sec(periodEnd), current_end: sec(nextEnd), notes: {} }),
    );

    expect(result).toMatchObject({ applied: true, extended: true });
    expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ amount: 7999, razorpayPlanId: "plan_pro_monthly" }) }),
      expect.anything(),
    );
  });

  it("a new contract created before a price change activates on the plan it was created with", async () => {
    planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 8999, priceYearly: 89990, active: true, razorpayPlanIds: { monthly: "plan_pro_new" } }];
    subscriptionsAre(null, null);
    const pinned = { tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: "monthly", razorpayPlanId: "plan_pro_monthly" };

    const ok = await applyRazorpaySubscriptionState(
      rzpSub({ plan_id: "plan_pro_monthly", notes: pinned, current_start: sec(periodStart), current_end: sec(periodEnd) }),
      capturedPayment,
    );
    const tampered = await applyRazorpaySubscriptionState(
      rzpSub({ id: "sub_rzp_2", plan_id: "plan_cheap", notes: pinned, current_start: sec(periodStart), current_end: sec(periodEnd) }),
      capturedPayment,
    );

    expect(ok).toMatchObject({ applied: true });
    expect(tampered).toMatchObject({ applied: false, reason: "unassociated subscription" });
  });

  it("AutoPay checkout uses the plan ID stored on the Plan record and pins it in the notes", async () => {
    planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 8999, priceYearly: 89990, active: true, razorpayPlanIds: { monthly: "plan_pro_new" } }];
    mockSubFindOne.mockReturnValue(lean(null));
    __setMockRazorpayData([], [], []);

    const result = await createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY });

    const { fetchRazorpaySubscription } = await import("@/lib/platform/billing/razorpayClient");
    const created = await fetchRazorpaySubscription(result.subscriptionId);
    expect(created.plan_id).toBe("plan_pro_new");
    expect(created.notes?.razorpayPlanId).toBe("plan_pro_new");
  });

  it("refuses AutoPay when the admin changed the price but no Razorpay plan exists at the new price", async () => {
    // The env plan was created at the catalogue price (₹7,999); the admin price is now ₹8,999.
    planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 8999, priceYearly: 89990, active: true }];
    mockSubFindOne.mockReturnValue(lean(null));

    await expect(
      createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("AutoPay unavailable at the payment provider", () => {
  it("a Razorpay rejection (e.g. Subscriptions 401) becomes a clear 503 with no payment, not a raw provider error", async () => {
    __setMockRazorpayData(undefined, undefined, undefined); // real client path
    process.env.RAZORPAY_KEY_ID = "rzp_test_key";
    mockSubFindOne.mockReturnValue(lean(null));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, statusText: "Unauthorized" }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY }),
      ).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringMatching(/temporarily unavailable.*No payment was taken/),
        details: { code: "AUTOPAY_UNAVAILABLE" },
      });
      expect(fetchMock).toHaveBeenCalledWith("https://api.razorpay.com/v1/subscriptions", expect.anything());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("recurring checkout creation", () => {
  it("refuses when no Razorpay plan is configured", async () => {
    delete process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY;
    await expect(
      createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("enrolls a paid one-time period in AutoPay with the first charge at the paid-through date", async () => {
    const paidUntil = new Date(Date.now() + 10 * DAY);
    mockSubFindOne.mockReturnValue(
      lean({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: "monthly", status: "active", currentPeriodEnd: paidUntil }),
    );

    const result = await createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY });

    expect(result.firstChargeAt?.getTime()).toBe(sec(paidUntil) * 1000);
  });

  it("sends a mid-period upgrade to the prorated one-time checkout", async () => {
    process.env.RAZORPAY_PLAN_ID_ENTERPRISE_MONTHLY = "plan_ent_monthly";
    mockSubFindOne.mockReturnValue(
      lean({ tenantId: "acme-corp", planKey: PLAN_KEY.PRO, billingCycle: "monthly", status: "active", currentPeriodEnd: new Date(Date.now() + DAY) }),
    );

    await expect(
      createRecurringCheckout({ tenantId: "acme-corp", planKey: PLAN_KEY.ENTERPRISE, billingCycle: BILLING_CYCLE.MONTHLY }),
    ).rejects.toMatchObject({ statusCode: 409, details: { code: "ORDER_CHECKOUT_REQUIRED" } });
  });
});

describe("scheduled worker: period end without renewal", () => {
  beforeEach(() => {
    mockEntFind.mockReturnValue(lean([])); // no matured plan changes
  });

  it("moves an active subscription past its period end into grace (not straight to FREE)", async () => {
    const now = new Date(periodEnd.getTime() + DAY);
    mockSubFind.mockReturnValue(
      lean([{ _id: "sub_doc_1", tenantId: "acme-corp", planKey: PLAN_KEY.PRO, status: "active", currentPeriodEnd: periodEnd }]),
    );

    const result = await runScheduledBillingOperations(now);

    expect(mockSubUpdateOne).toHaveBeenCalledWith(
      { _id: "sub_doc_1", status: "active", currentPeriodEnd: periodEnd },
      { $set: { status: "past_due", gracePeriodEndsAt: new Date(periodEnd.getTime() + GRACE) } },
    );
    expect(result.expiredSubscriptions).toBe(0);
    expect(mockEntFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("ends paid access at period end for a subscription canceled at period end", async () => {
    const now = new Date(periodEnd.getTime() + 60_000);
    mockSubFind.mockReturnValue(
      lean([{ _id: "sub_doc_1", tenantId: "acme-corp", planKey: PLAN_KEY.PRO, status: "active", cancelAtPeriodEnd: true, currentPeriodEnd: periodEnd }]),
    );
    mockSubFindOneAndUpdate.mockResolvedValueOnce({ _id: "sub_doc_1", status: "canceled" });

    const result = await runScheduledBillingOperations(now);

    expect(result.expiredSubscriptions).toBe(1);
    expect(mockEntFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "acme-corp" },
      expect.objectContaining({ $set: { planKey: PLAN_KEY.FREE, effectiveFrom: now } }),
    );
  });
});
