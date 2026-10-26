import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockRunScheduledBillingOperations } = vi.hoisted(() => ({
  mockRunScheduledBillingOperations: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn() }));

vi.mock("@/lib/platform/billing/scheduledWorker", () => ({
  runScheduledBillingOperations: mockRunScheduledBillingOperations,
}));

import { getJobDefinition } from "@/lib/platform/scheduler/registry";
import PlatformInvoice from "@/models/platform/PlatformInvoice";
import { resolveSellerDetails } from "@/lib/platform/billing/invoiceService";

describe("platform billing worker is driven by the shared scheduler", () => {
  it("is registered with run-due so the external timer actually invokes it", async () => {
    const job = getJobDefinition("platform-billing-scheduled-changes");
    expect(job).toBeDefined();

    mockRunScheduledBillingOperations.mockResolvedValueOnce({
      processedDowngrades: 1,
      expiredSubscriptions: 0,
      errors: [],
    });
    await expect(job!.handler()).resolves.toMatchObject({ processedDowngrades: 1 });
  });

  it("surfaces worker errors as a failed run instead of a silent success", async () => {
    mockRunScheduledBillingOperations.mockResolvedValueOnce({
      processedDowngrades: 0,
      expiredSubscriptions: 0,
      errors: ["Error processing expired subscriptions: boom"],
    });
    await expect(getJobDefinition("platform-billing-scheduled-changes")!.handler()).rejects.toThrow(/boom/);
  });
});

describe("invoice supplier particulars are never fabricated", () => {
  const SELLER_KEYS = ["PLATFORM_SELLER_LEGAL_NAME", "PLATFORM_SELLER_ADDRESS", "PLATFORM_SELLER_STATE", "PLATFORM_SELLER_GSTIN", "PLATFORM_SELLER_PAN"];
  beforeEach(() => {
    for (const k of SELLER_KEYS) delete process.env[k];
  });

  it("refuses to issue a tax invoice under live keys when supplier details are not configured", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_live_x";
    expect(() => resolveSellerDetails()).toThrow(/not configured/);
  });

  it("issues only a marked specimen (no GSTIN/PAN) in sandbox without configuration", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_x";
    const seller = resolveSellerDetails();
    expect(seller.sandbox).toBe(true);
    expect(seller.details.name).toMatch(/NOT A TAX INVOICE/);
    expect(seller.details.gstin).toBeUndefined();
    expect(seller.details.pan).toBeUndefined();
  });

  it("uses exactly the configured supplier particulars and state", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_live_x";
    Object.assign(process.env, {
      PLATFORM_SELLER_LEGAL_NAME: "Configured Legal Name",
      PLATFORM_SELLER_ADDRESS: "Configured Address",
      PLATFORM_SELLER_STATE: "Maharashtra",
      PLATFORM_SELLER_GSTIN: "CONFIGURED-GSTIN",
      PLATFORM_SELLER_PAN: "CONFIGURED-PAN",
    });
    expect(resolveSellerDetails()).toEqual({
      details: { name: "Configured Legal Name", address: "Configured Address", gstin: "CONFIGURED-GSTIN", pan: "CONFIGURED-PAN", sacCode: "998311" },
      state: "Maharashtra",
      sandbox: false,
    });
  });
});

describe("PlatformInvoice duplicate protection", () => {
  it("enforces one invoice per Razorpay payment at the database level", () => {
    const paymentIdIndex = PlatformInvoice.schema
      .indexes()
      .find(([fields]) => Object.keys(fields).join() === "razorpayPaymentId");
    expect(paymentIdIndex?.[1]).toMatchObject({ unique: true });
  });
});
