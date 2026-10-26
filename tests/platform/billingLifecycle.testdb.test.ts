/**
 * Opt-in integration run against the configured TESTING database (never production):
 *   BILLING_DB_IT=1 npx vitest run tests/platform/billingLifecycle.testdb.test.ts
 * Drives the real webhook route with locally signed payloads for a synthetic tenant. This is NOT
 * a Razorpay sandbox test: Razorpay never sends these events, and the cancel call uses the client's
 * mock registry. Payment entities are omitted so no invoice number is consumed. Records are left
 * in place under the synthetic tenant id printed below (nothing is deleted).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const RUN = process.env.BILLING_DB_IT === "1";
const DAY = 24 * 60 * 60 * 1000;
const TENANT = `it-billing-${Date.now()}`;
const TENANT_EXPIRED = `${TENANT}-expired`;
const PLAN_ID = "plan_it_synthetic_pro_monthly";
const SUB_ID = `sub_it_${Date.now()}`;
const SUB_ID_EXPIRED = `${SUB_ID}_x`;

let POST: (req: NextRequest) => Promise<Response>;
let PlatformSubscription: typeof import("@/models/platform/PlatformSubscription").default;
let OrganizationEntitlement: typeof import("@/models/platform/OrganizationEntitlement").default;
let resolveEntitlements: typeof import("@/lib/platform/entitlements/resolve").resolveEntitlements;
let invalidate: typeof import("@/lib/platform/entitlements/resolve").invalidateEntitlementsCache;
let recurring: typeof import("@/lib/platform/billing/recurringService");
let checkout: typeof import("@/lib/platform/billing/checkoutService");
let rzp: typeof import("@/lib/platform/billing/razorpayClient");

const sec = (ms: number) => Math.floor(ms / 1000);

function subEntity(id: string, tenantId: string, start: number, end: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    entity: "subscription",
    plan_id: PLAN_ID,
    status: "active",
    current_start: sec(start),
    current_end: sec(end),
    ended_at: null,
    quantity: 1,
    notes: { tenantId, planKey: "pro", billingCycle: "monthly" },
    charge_at: null,
    total_count: 120,
    paid_count: 1,
    remaining_count: 119,
    ...extra,
  };
}

async function send(eventId: string, event: string, payload: Record<string, unknown>) {
  const body = JSON.stringify({ id: eventId, event, payload });
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!).update(body).digest("hex");
  const res = await POST(
    new NextRequest("http://localhost/api/platform/billing/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": sig },
      body,
    }),
  );
  return { status: res.status, json: await res.json() };
}

const sub = (tenantId: string) => PlatformSubscription.findOne({ tenantId }).lean();
const ent = (tenantId: string) => OrganizationEntitlement.findOne({ tenantId }).lean();

describe.skipIf(!RUN)("billing lifecycle against the testing database (local signed webhooks)", () => {
  beforeAll(async () => {
    dotenv.config();
    if (!process.env.RAZORPAY_KEY_ID?.startsWith("rzp_test_")) throw new Error("Refusing to run without test-mode keys.");
    if (!process.env.RAZORPAY_WEBHOOK_SECRET) throw new Error("RAZORPAY_WEBHOOK_SECRET is required.");
    process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY = PLAN_ID;

    ({ POST } = await import("@/app/api/platform/billing/webhook/route"));
    PlatformSubscription = (await import("@/models/platform/PlatformSubscription")).default;
    OrganizationEntitlement = (await import("@/models/platform/OrganizationEntitlement")).default;
    ({ resolveEntitlements, invalidateEntitlementsCache: invalidate } = await import("@/lib/platform/entitlements/resolve"));
    recurring = await import("@/lib/platform/billing/recurringService");
    checkout = await import("@/lib/platform/billing/checkoutService");
    rzp = await import("@/lib/platform/billing/razorpayClient");
    console.log(`Synthetic tenants: ${TENANT}, ${TENANT_EXPIRED}`);
  });

  afterAll(async () => {
    if (RUN) await mongoose.connection.close();
  });

  const t0 = Date.now() - DAY;
  const p1End = t0 + 30 * DAY;
  const p2End = p1End + 30 * DAY;

  it("activation grants the plan with paid access = period end + 3 days", async () => {
    const r = await send(`evt_it_act_${SUB_ID}`, "subscription.activated", {
      subscription: { entity: subEntity(SUB_ID, TENANT, t0, p1End) },
    });
    expect(r.status).toBe(200);
    expect(r.json.outcome).toBe("applied");

    const s = await sub(TENANT);
    expect(s?.status).toBe("active");
    expect(s?.razorpaySubscriptionId).toBe(SUB_ID);
    expect(new Date(s!.currentPeriodEnd).getTime()).toBe(sec(p1End) * 1000);
    const e = await ent(TENANT);
    expect(e?.planKey).toBe("pro");
    expect(new Date(e!.paidAccessEndsAt!).getTime()).toBe(sec(p1End) * 1000 + 3 * DAY);
    invalidate(TENANT);
    expect((await resolveEntitlements(TENANT)).planKey).toBe("pro");
  });

  it("a redelivered event id is deduplicated, and a new event for the same period does not extend access", async () => {
    const before = await sub(TENANT);
    const again = await send(`evt_it_act_${SUB_ID}`, "subscription.activated", {
      subscription: { entity: subEntity(SUB_ID, TENANT, t0, p1End) },
    });
    expect(again.json).toMatchObject({ isDuplicate: true, status: "processed" });

    await send(`evt_it_chg_dup_${SUB_ID}`, "subscription.charged", {
      subscription: { entity: subEntity(SUB_ID, TENANT, t0, p1End) },
    });
    const after = await sub(TENANT);
    expect(new Date(after!.currentPeriodEnd).getTime()).toBe(new Date(before!.currentPeriodEnd).getTime());
    expect(new Date(after!.updatedAt).getTime()).toBe(new Date(before!.updatedAt).getTime());
  });

  it("renewal extends to the next period end", async () => {
    await send(`evt_it_chg2_${SUB_ID}`, "subscription.charged", {
      subscription: { entity: subEntity(SUB_ID, TENANT, p1End, p2End) },
    });
    const s = await sub(TENANT);
    expect(new Date(s!.currentPeriodEnd).getTime()).toBe(sec(p2End) * 1000);
    expect(new Date((await ent(TENANT))!.paidAccessEndsAt!).getTime()).toBe(sec(p2End) * 1000 + 3 * DAY);
  });

  it("failed renewal sets past_due with grace anchored to period end; a second failure does not move it", async () => {
    await send(`evt_it_pend_${SUB_ID}`, "subscription.pending", {
      subscription: { entity: subEntity(SUB_ID, TENANT, p1End, p2End, { status: "pending" }) },
    });
    const s1 = await sub(TENANT);
    expect(s1?.status).toBe("past_due");
    expect(new Date(s1!.gracePeriodEndsAt!).getTime()).toBe(sec(p2End) * 1000 + 3 * DAY);

    await send(`evt_it_fail_${SUB_ID}`, "payment.failed", {
      payment: { entity: { id: `pay_it_fail_${SUB_ID}`, subscription_id: SUB_ID } },
    });
    const s2 = await sub(TENANT);
    expect(new Date(s2!.gracePeriodEndsAt!).getTime()).toBe(new Date(s1!.gracePeriodEndsAt!).getTime());
  });

  it("a successful retry restores active and clears grace", async () => {
    const p3End = p2End + 30 * DAY;
    await send(`evt_it_chg3_${SUB_ID}`, "subscription.charged", {
      subscription: { entity: subEntity(SUB_ID, TENANT, p2End, p3End) },
    });
    const s = await sub(TENANT);
    expect(s?.status).toBe("active");
    expect(s?.gracePeriodEndsAt ?? null).toBeNull();
  });

  it("AutoPay cancellation survives canceling a scheduled plan change (regression)", async () => {
    const s = await sub(TENANT);
    // Razorpay cancel call goes to the client's mock registry; the DB writes are real.
    rzp.__setMockRazorpayData(undefined, [subEntity(SUB_ID, TENANT, p2End, new Date(s!.currentPeriodEnd).getTime()) as never], undefined);
    try {
      const { accessUntil } = await recurring.cancelRecurringAtPeriodEnd(TENANT);
      expect(accessUntil.getTime()).toBe(new Date(s!.currentPeriodEnd).getTime());
    } finally {
      rzp.__setMockRazorpayData(undefined, undefined, undefined);
    }
    expect(new Date((await ent(TENANT))!.paidAccessEndsAt!).getTime()).toBe(new Date(s!.currentPeriodEnd).getTime());

    await checkout.cancelScheduledPlanChange(TENANT);
    expect((await sub(TENANT))?.cancelAtPeriodEnd).toBe(true);
  });

  it("access is denied by the resolver once the paid-through date has passed", async () => {
    const start = Date.now() - 31 * DAY;
    const end = Date.now() - DAY;
    await send(`evt_it_act_${SUB_ID_EXPIRED}`, "subscription.activated", {
      subscription: { entity: subEntity(SUB_ID_EXPIRED, TENANT_EXPIRED, start, end) },
    });
    invalidate(TENANT_EXPIRED);
    expect((await resolveEntitlements(TENANT_EXPIRED)).planKey).toBe("pro"); // still inside grace

    await send(`evt_it_cxl_${SUB_ID_EXPIRED}`, "subscription.cancelled", {
      subscription: { entity: subEntity(SUB_ID_EXPIRED, TENANT_EXPIRED, start, end, { status: "cancelled", ended_at: sec(end) }) },
    });
    invalidate(TENANT_EXPIRED);
    expect((await resolveEntitlements(TENANT_EXPIRED)).planKey).toBe("free");
  });

  describe("Global Admin views of the same records (real gateway, real AdminRole)", () => {
    const admin = { id: "it-admin", role: "global_admin", sessionId: "it" };

    it("records billing audit events once each, including the tenant-user cancellation", async () => {
      const PlatformAuditLog = (await import("@/models/platform/PlatformAuditLog")).default;
      const rows = await PlatformAuditLog.find({ tenantId: TENANT, eventCategory: "subscription" }).lean();
      const count = (t: string) => rows.filter((r) => r.eventType === t).length;
      expect(count("subscription_activated")).toBe(1); // redelivered activation was not re-audited
      expect(count("subscription_renewed")).toBe(2); // period 2 and period 3
      expect(count("payment_failed")).toBe(1); // pending + payment.failed in the same period
      const cancel = rows.find((r) => r.eventType === "plan_cancelled");
      expect(cancel?.actorType).toBe("tenant_user");
    });

    it("raises exactly one payment-failure alert for the failed period", async () => {
      const PlatformAlert = (await import("@/models/platform/PlatformAlert")).default;
      expect(await PlatformAlert.countDocuments({ tenantId: TENANT, alertType: "payment_failure" })).toBe(1);
    });

    it("Billing tab shows this tenant only, and is denied to a role without the capability", async () => {
      const { getOrganizationBilling } = await import("@/lib/platform/organizations/detail");
      const billing = (await getOrganizationBilling(admin as never, "billing acceptance test", TENANT)) as any;
      expect(billing.subscription).toMatchObject({ autoPay: true, cancelAtPeriodEnd: true, razorpaySubscriptionId: SUB_ID });
      expect(billing.paidAccessEndsAt).toBeTruthy();

      const other = (await getOrganizationBilling(admin as never, "billing acceptance test", TENANT_EXPIRED)) as any;
      expect(other.subscription.razorpaySubscriptionId).toBe(SUB_ID_EXPIRED);

      await expect(
        getOrganizationBilling({ id: "it-nobody", role: "it_role_without_capabilities", sessionId: "it" } as never, "denied", TENANT),
      ).rejects.toThrow(/lacks required capability/);
    });

    it("global search finds the UAT platform invoice and its Razorpay payment", async () => {
      const { globalSearch } = await import("@/lib/platform/search/globalSearch");
      const PlatformInvoice = (await import("@/models/platform/PlatformInvoice")).default;
      const inv = await PlatformInvoice.findOne({ invoiceNumber: "AUP-INV-2026-00001" }).lean();

      const byNumber = await globalSearch(admin as never, "billing acceptance test", "AUP-INV-2026-00001");
      expect(byNumber).toEqual(expect.arrayContaining([expect.objectContaining({ type: "platform_invoice", label: "AUP-INV-2026-00001" })]));
      const byPayment = await globalSearch(admin as never, "billing acceptance test", inv!.razorpayPaymentId);
      expect(byPayment).toEqual(expect.arrayContaining([expect.objectContaining({ type: "transaction", link: `/platform/organizations/${inv!.tenantId}?tab=billing` })]));
    });

    it("dashboard KPIs count platform subscriptions and recurring (AutoPay-only) revenue", async () => {
      const { getDashboardKpis } = await import("@/lib/platform/dashboard");
      const { computeRecurringRevenue } = await import("@/lib/platform/billing/analyticsService");
      const kpis = (await getDashboardKpis(admin as never, "billing acceptance test")) as any;

      const active = await PlatformSubscription.find({ status: "active" }).lean();
      expect(kpis.activeSubscriptions).toBe(active.length);
      expect(kpis.recurringMrr).toBe(computeRecurringRevenue(active).mrr);
      // The UAT one-time Enterprise period (no Razorpay subscription) is active but not recurring.
      const oneTime = active.filter((s) => !s.razorpaySubscriptionId);
      expect(oneTime.length).toBeGreaterThan(0);
      expect(kpis.recurringMrr).toBe(computeRecurringRevenue(active.filter((s) => s.razorpaySubscriptionId)).mrr);
    });
  });
});
