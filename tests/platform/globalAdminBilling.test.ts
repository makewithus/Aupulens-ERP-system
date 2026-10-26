import { describe, it, expect, vi, beforeEach } from "vitest";

const { data, mockRead, model } = vi.hoisted(() => {
  const data = {} as Record<string, unknown>;
  // Chainable query stub: find()/findOne() → .sort/.limit/.select → .lean()
  const chain = (rows: unknown) => {
    const c: Record<string, unknown> = {};
    c.sort = () => c;
    c.limit = () => c;
    c.select = () => c;
    c.lean = async () => rows;
    return c;
  };
  const model = (key: string) => ({
    default: {
      find: vi.fn(() => chain(data[key] ?? [])),
      findOne: vi.fn(() => chain(data[key] ?? null)),
    },
  });
  return { data, model, mockRead: vi.fn(async (opts: { run: () => Promise<unknown> }) => opts.run()) };
});

vi.mock("@/lib/db", () => ({ default: vi.fn() }));
vi.mock("@/lib/platform/tenancy/crossTenant", () => ({ withCrossTenantRead: mockRead }));
vi.mock("@/models/admin/Organization", () => model("org"));
vi.mock("@/models/auth/User", () => model("user"));
vi.mock("@/models/platform/AdminUser", () => model("admin"));
vi.mock("@/models/platform/PlatformAuditLog", () => model("audit"));
vi.mock("@/models/admin/SubscriptionEvent", () => model("subEvent"));
vi.mock("@/models/platform/AiUsageRecord", () => model("ai"));
vi.mock("@/models/platform/ApiKey", () => model("apiKey"));
vi.mock("@/models/finance/Invoice", () => model("financeInvoice"));
vi.mock("@/models/sales/SalesInvoice", () => ({ SalesInvoice: model("salesInvoice").default }));
vi.mock("@/models/platform/PlatformInvoice", () => model("platformInvoices"));
vi.mock("@/models/platform/PlatformPayment", () => model("platformPayments"));
vi.mock("@/models/platform/PlatformSubscription", () => model("platformSubscription"));
vi.mock("@/models/platform/OrganizationEntitlement", () => model("entitlement"));

import { globalSearch } from "@/lib/platform/search/globalSearch";
import { getOrganizationBilling } from "@/lib/platform/organizations/detail";
import { computeRecurringRevenue } from "@/lib/platform/billing/analyticsService";

const actor = { id: "admin-1", role: "global_super_admin", sessionId: "s" } as never;

beforeEach(() => {
  for (const k of Object.keys(data)) delete data[k];
  mockRead.mockClear();
});

describe("global search covers platform invoices and transactions", () => {
  it("returns platform invoices and Razorpay payments, linking to the organisation billing tab, through the audited gateway", async () => {
    data.platformInvoices = [{ _id: "inv1", invoiceNumber: "AUP-INV-2026-00001", tenantId: "acme", amount: 49999 }];
    data.platformPayments = [{ _id: "pay1", razorpayPaymentId: "pay_ABC", status: "captured", tenantId: "acme", amount: 49999 }];

    const results = await globalSearch(actor, "support ticket", "pay_ABC");

    expect(mockRead).toHaveBeenCalledWith(expect.objectContaining({ capability: "global_search" }));
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "platform_invoice", label: "AUP-INV-2026-00001", link: "/platform/organizations/acme?tab=billing" }),
        expect.objectContaining({ type: "transaction", label: "pay_ABC", link: "/platform/organizations/acme?tab=billing" }),
      ]),
    );
  });
});

describe("organisation Billing tab", () => {
  it("returns the subscription, paid-access window, invoices (specimen-flagged) and payments", async () => {
    data.platformSubscription = {
      planKey: "enterprise",
      billingCycle: "monthly",
      status: "past_due",
      amount: 49999,
      currency: "INR",
      currentPeriodStart: new Date("2026-10-26"),
      currentPeriodEnd: new Date("2026-11-25"),
      cancelAtPeriodEnd: false,
      gracePeriodEndsAt: new Date("2026-11-28"),
      razorpaySubscriptionId: "sub_1",
    };
    data.entitlement = { paidAccessEndsAt: new Date("2026-11-28") };
    data.platformInvoices = [
      { _id: "i1", invoiceNumber: "AUP-INV-2026-00001", amount: 49999, status: "paid", sellerDetails: { gstin: "29AABCA1234F1Z5" } },
      { _id: "i2", invoiceNumber: "AUP-INV-2026-00002", amount: 49999, status: "paid", sellerDetails: { gstin: "REAL-CONFIGURED" } },
    ];
    data.platformPayments = [{ _id: "p1", razorpayPaymentId: "pay_1", amount: 49999, status: "failed", errorDescription: "Bank declined" }];

    const billing = (await getOrganizationBilling(actor, "support", "acme")) as any;

    expect(mockRead).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "acme", capability: "view_organizations" }));
    expect(billing.subscription).toMatchObject({ status: "past_due", autoPay: true, gracePeriodEndsAt: new Date("2026-11-28") });
    expect(billing.paidAccessEndsAt).toEqual(new Date("2026-11-28"));
    expect(billing.invoices.map((i: any) => i.specimen)).toEqual([true, false]);
    expect(billing.payments[0]).toMatchObject({ status: "failed", errorDescription: "Bank declined" });
  });
});

describe("recurring revenue excludes one-time charges", () => {
  it("counts only AutoPay contracts, yearly at one-twelfth", () => {
    expect(
      computeRecurringRevenue([
        { amount: 7999, billingCycle: "monthly", razorpaySubscriptionId: "sub_a" },
        { amount: 35990, billingCycle: "yearly", razorpaySubscriptionId: "sub_b" },
        { amount: 49999, billingCycle: "monthly" }, // one-time order period
        { amount: 1234, billingCycle: "monthly", razorpaySubscriptionId: null }, // prorated one-time upgrade
      ]),
    ).toEqual({ mrr: 10998.17, arr: 131978.04, annualValue: 7999 * 12 + 35990 });
  });
});
