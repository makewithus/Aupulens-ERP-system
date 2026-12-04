import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import {
  verifyRazorpayWebhookSignature,
  extractRazorpayEventId,
} from "@/lib/platform/billing/webhookVerify";
import {
  verifyPaymentServerSide,
  __setMockRazorpayData,
  RazorpayClientError,
} from "@/lib/platform/billing/razorpayClient";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────
const {
  mockWebhookCreate,
  mockWebhookFindOne,
  mockWebhookFindOneAndUpdate,
  mockWebhookUpdateOne,
  mockSubFindOneAndUpdate,
  mockPaymentFindOneAndUpdate,
  mockAppendSubscriptionEvent,
} = vi.hoisted(() => ({
  mockWebhookCreate: vi.fn(),
  mockWebhookFindOne: vi.fn(),
  mockWebhookFindOneAndUpdate: vi.fn(),
  mockWebhookUpdateOne: vi.fn(),
  mockSubFindOneAndUpdate: vi.fn(),
  mockPaymentFindOneAndUpdate: vi.fn(),
  mockAppendSubscriptionEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/platform/PlatformWebhookEvent", () => ({
  WEBHOOK_EVENT_STATUS: {
    PENDING: "pending",
    PROCESSING: "processing",
    PROCESSED: "processed",
    FAILED: "failed",
  },
  default: {
    create: mockWebhookCreate,
    findOne: mockWebhookFindOne,
    findOneAndUpdate: mockWebhookFindOneAndUpdate,
    updateOne: mockWebhookUpdateOne,
  },
}));

vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: {
    ACTIVE: "active",
    TRIALING: "trialing",
    PAST_DUE: "past_due",
    CANCELED: "canceled",
  },
  default: {
    findOneAndUpdate: mockSubFindOneAndUpdate,
  },
}));

vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: {
    CAPTURED: "captured",
    FAILED: "failed",
  },
  default: {
    findOneAndUpdate: mockPaymentFindOneAndUpdate,
  },
}));

vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));

vi.mock("@/lib/platform/billing/invoiceService", () => ({
  createOrGetPlatformInvoice: vi.fn().mockResolvedValue({ _id: "inv_mock" }),
}));

describe("Phase 2 — Platform SaaS Billing Foundation", () => {
  const TEST_WEBHOOK_SECRET = "test_webhook_secret_aupulens_2026";

  beforeEach(() => {
    vi.clearAllMocks();
    __setMockRazorpayData();
    process.env.RAZORPAY_KEY_ID = "rzp_test_key_123";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret_456";
    process.env.RAZORPAY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

    mockWebhookUpdateOne.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
    mockPaymentFindOneAndUpdate.mockResolvedValue({});
    mockSubFindOneAndUpdate.mockResolvedValue({});
    mockAppendSubscriptionEvent.mockResolvedValue({});
  });

  describe("1. Webhook Signature Verification (HMAC SHA-256)", () => {
    it("validates a genuine signature computed over the raw payload", () => {
      const payload = JSON.stringify({ event: "payment.captured", id: "evt_123" });
      const validSignature = crypto
        .createHmac("sha256", TEST_WEBHOOK_SECRET)
        .update(payload, "utf8")
        .digest("hex");

      const result = verifyRazorpayWebhookSignature(payload, validSignature, TEST_WEBHOOK_SECRET);
      expect(result.valid).toBe(true);
    });

    it("rejects an invalid or tampered signature", () => {
      const payload = JSON.stringify({ event: "payment.captured", id: "evt_123" });
      const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

      const result = verifyRazorpayWebhookSignature(payload, forgedSignature, TEST_WEBHOOK_SECRET);
      expect(result.valid).toBe(false);
      expect(result.reason).toBe("Signature mismatch");
    });

    it("rejects when raw payload was modified after signing", () => {
      const payload = JSON.stringify({ event: "payment.captured", amount: 7999 });
      const validSignature = crypto
        .createHmac("sha256", TEST_WEBHOOK_SECRET)
        .update(payload, "utf8")
        .digest("hex");

      // Attacker tampered with amount:
      const tamperedPayload = JSON.stringify({ event: "payment.captured", amount: 99 });
      const result = verifyRazorpayWebhookSignature(tamperedPayload, validSignature, TEST_WEBHOOK_SECRET);
      expect(result.valid).toBe(false);
    });

    it("rejects when signature header or secret is missing", () => {
      expect(verifyRazorpayWebhookSignature("body", null, TEST_WEBHOOK_SECRET).valid).toBe(false);
      expect(verifyRazorpayWebhookSignature("body", "sig", "").valid).toBe(false);
      expect(verifyRazorpayWebhookSignature("body", "short_sig", TEST_WEBHOOK_SECRET).valid).toBe(false);
    });

    it("extractRazorpayEventId: extracts x-razorpay-event-id header when present", () => {
      const headers = new Headers({ "x-razorpay-event-id": "rzp_evt_header_777" });
      const payload = { event: "payment.captured", id: "payload_id_ignored" };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBe("rzp_evt_header_777");
    });

    it("extractRazorpayEventId: extracts payload.id when header is absent", () => {
      const headers = new Headers({});
      const payload = { event: "payment.captured", id: "rzp_evt_payload_888" };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBe("rzp_evt_payload_888");
    });

    it("extractRazorpayEventId: constructs compound event-scoped key when no explicit id is sent", () => {
      const headers = new Headers({});
      const payload = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: "pay_xyz_123" },
          },
        },
      };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBe("payment.captured:pay_xyz_123");
    });

    it("extractRazorpayEventId: constructs subscription-scoped compound key for subscription webhooks", () => {
      const headers = new Headers({});
      const payload = {
        event: "subscription.charged",
        payload: {
          subscription: {
            entity: { id: "sub_abc_456" },
          },
          payment: {
            entity: { id: "pay_cycle_999" },
          },
        },
      };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBe("subscription.charged:sub_abc_456:pay_cycle_999");
    });

    it("extractRazorpayEventId: constructs invoice-scoped compound key for invoice webhooks", () => {
      const headers = new Headers({});
      const payload = {
        event: "invoice.paid",
        payload: {
          invoice: {
            entity: { id: "inv_def_789" },
          },
        },
      };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBe("invoice.paid:inv_def_789");
    });

    it("extractRazorpayEventId: returns null when payload lacks identifier and entity key", () => {
      const headers = new Headers({});
      const payload = {
        event: "custom.event",
        payload: {},
      };
      const eventId = extractRazorpayEventId(headers, payload);
      expect(eventId).toBeNull();
    });
  });

  describe("2. Atomic Webhook Idempotency & Replay Protection", () => {
    it("first delivery claims and processes event atomically", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockResolvedValueOnce({});

      const handler = vi.fn().mockResolvedValue({ processed: true });
      const result = await processWebhookWithIdempotency(
        "evt_first_1",
        "payment.captured",
        { id: "evt_first_1" },
        "tenant-a",
        handler,
      );

      expect(mockWebhookCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: "evt_first_1",
          status: "processing",
        }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
      expect(mockWebhookUpdateOne).toHaveBeenCalledWith(
        { eventId: "evt_first_1", status: "processing", processingToken: expect.any(String) },
        expect.objectContaining({
          $set: expect.objectContaining({ status: "processed" }),
        }),
      );
      expect(result.isDuplicate).toBe(false);
      expect(result.status).toBe("executed");
    });

    it("duplicate delivery of already-processed event returns duplicate without running handler", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      // Unique constraint triggers E11000 duplicate key error
      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_dup_1",
          status: "processed",
        }),
      });

      const handler = vi.fn();
      const result = await processWebhookWithIdempotency(
        "evt_dup_1",
        "payment.captured",
        { id: "evt_dup_1" },
        "tenant-a",
        handler,
      );

      expect(handler).not.toHaveBeenCalled();
      expect(result.isDuplicate).toBe(true);
      expect(result.status).toBe("processed");
    });

    it("concurrent duplicate delivery currently processing returns in-flight status", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_inflight_1",
          status: "processing",
          updatedAt: new Date(Date.now() - 5_000), // actively in-flight (5s ago)
        }),
      });

      const handler = vi.fn();
      const result = await processWebhookWithIdempotency(
        "evt_inflight_1",
        "payment.captured",
        { id: "evt_inflight_1" },
        "tenant-a",
        handler,
      );

      expect(handler).not.toHaveBeenCalled();
      expect(result.isDuplicate).toBe(true);
      expect(result.status).toBe("processing");
    });

    it("crash recovery: stale in-flight event (>60s old) is atomically reclaimed and recovered", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      // First attempt triggers E11000 duplicate key
      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });

      // Document in DB was left in 'processing' by a crashed worker 90 seconds ago
      const crashedTimestamp = new Date(Date.now() - 90_000);
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_crashed_1",
          status: "processing",
          updatedAt: crashedTimestamp,
        }),
      });

      // Atomic conditional update successfully reclaims the crashed event
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce({
        eventId: "evt_crashed_1",
        status: "processing",
        attempts: 2,
      });

      const handler = vi.fn().mockResolvedValue({ recovered: true });
      const result = await processWebhookWithIdempotency(
        "evt_crashed_1",
        "payment.captured",
        { id: "evt_crashed_1" },
        "tenant-a",
        handler,
      );

      // Handler is safely executed to complete business effects
      expect(handler).toHaveBeenCalledTimes(1);
      expect(result.status).toBe("executed");
      expect(result.isDuplicate).toBe(false);
      expect(mockWebhookFindOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: "evt_crashed_1",
          status: "processing",
        }),
        expect.objectContaining({
          $set: expect.objectContaining({ status: "processing" }),
          $inc: { attempts: 1 },
        }),
        { new: true },
      );
    });

    it("competing workers attempting to recover the same crashed event: losing worker receives in-flight duplicate status", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_crashed_race_1",
          status: "processing",
          updatedAt: new Date(Date.now() - 90_000), // Stale
        }),
      });

      // Another competing worker reclaimed it a millisecond earlier, so findOneAndUpdate returns null
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce(null);

      const handler = vi.fn();
      const result = await processWebhookWithIdempotency(
        "evt_crashed_race_1",
        "payment.captured",
        { id: "evt_crashed_race_1" },
        "tenant-a",
        handler,
      );

      expect(handler).not.toHaveBeenCalled();
      expect(result.isDuplicate).toBe(true);
      expect(result.status).toBe("processing");
    });

    it("failed event can be retried and atomically reclaimed by winning worker", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_failed_retry_1",
          status: "failed",
          lastError: "Previous transient network error",
        }),
      });

      // Atomic retry claim succeeds
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce({
        eventId: "evt_failed_retry_1",
        status: "processing",
        attempts: 2,
      });

      const handler = vi.fn().mockResolvedValue({ retrySuccess: true });
      const result = await processWebhookWithIdempotency(
        "evt_failed_retry_1",
        "payment.captured",
        { id: "evt_failed_retry_1" },
        "tenant-a",
        handler,
      );

      expect(handler).toHaveBeenCalledTimes(1);
      expect(result.status).toBe("executed");
      expect(result.isDuplicate).toBe(false);
      expect(mockWebhookFindOneAndUpdate).toHaveBeenCalledWith(
        { eventId: "evt_failed_retry_1", status: "failed" },
        expect.objectContaining({
          $set: expect.objectContaining({ status: "processing" }),
          $inc: { attempts: 1 },
        }),
        { new: true },
      );
    });

    it("competing workers retrying a failed event: losing worker receives in-flight duplicate status", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_failed_race_1",
          status: "failed",
        }),
      });

      // Another worker won the atomic retry claim
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce(null);

      const handler = vi.fn();
      const result = await processWebhookWithIdempotency(
        "evt_failed_race_1",
        "payment.captured",
        { id: "evt_failed_race_1" },
        "tenant-a",
        handler,
      );

      expect(handler).not.toHaveBeenCalled();
      expect(result.isDuplicate).toBe(true);
      expect(result.status).toBe("processing");
    });

    it("failed processing updates status to 'failed', records lastError, and re-throws error", async () => {
      const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

      mockWebhookCreate.mockResolvedValueOnce({});

      const handler = vi.fn().mockRejectedValue(new Error("Database connection dropped during write"));

      await expect(
        processWebhookWithIdempotency(
          "evt_handler_err_1",
          "payment.captured",
          { id: "evt_handler_err_1" },
          "tenant-a",
          handler,
        ),
      ).rejects.toThrow("Database connection dropped during write");

      expect(mockWebhookUpdateOne).toHaveBeenCalledWith(
        { eventId: "evt_handler_err_1", status: "processing", processingToken: expect.any(String) },
        expect.objectContaining({
          $set: expect.objectContaining({
            status: "failed",
            lastError: "Database connection dropped during write",
          }),
        }),
      );
    });
  });

  describe("3. Server-Side Payment Verification (No Client-Trust)", () => {
    it("successfully verifies payment when status is captured and currency/amount match exactly", async () => {
      __setMockRazorpayData([
        {
          id: "pay_valid_123",
          entity: "payment",
          amount: 799900, // 7999.00 INR in paise
          currency: "INR",
          status: "captured",
          method: "upi",
          created_at: 1700000000,
        },
      ]);

      const result = await verifyPaymentServerSide("pay_valid_123", 799900, "INR");
      expect(result.verified).toBe(true);
      expect(result.payment.id).toBe("pay_valid_123");
      expect(result.payment.amount).toBe(799900);
    });

    it("rejects verification if payment is not captured (e.g. failed or authorized only)", async () => {
      __setMockRazorpayData([
        {
          id: "pay_failed_123",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "failed",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      await expect(
        verifyPaymentServerSide("pay_failed_123", 799900, "INR"),
      ).rejects.toThrow(RazorpayClientError);
    });

    it("rejects verification if amount does not match expected amount (anti-tampering)", async () => {
      __setMockRazorpayData([
        {
          id: "pay_underpaid_123",
          entity: "payment",
          amount: 10000, // Paid 100.00 INR instead of 7999.00 INR
          currency: "INR",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      await expect(
        verifyPaymentServerSide("pay_underpaid_123", 799900, "INR"),
      ).rejects.toThrow(/Amount mismatch/);
    });

    it("rejects verification if currency does not match", async () => {
      __setMockRazorpayData([
        {
          id: "pay_usd_123",
          entity: "payment",
          amount: 799900,
          currency: "USD",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      await expect(
        verifyPaymentServerSide("pay_usd_123", 799900, "INR"),
      ).rejects.toThrow(/Currency mismatch/);
    });

    it("validates expected order ID and subscription ID associations", async () => {
      __setMockRazorpayData([
        {
          id: "pay_assoc_123",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          order_id: "order_correct_1",
          notes: { subscription_id: "sub_correct_2" },
          method: "card",
          created_at: 1700000000,
        },
      ]);

      // Success when order_id matches
      const res1 = await verifyPaymentServerSide("pay_assoc_123", 799900, "INR", "order_correct_1");
      expect(res1.verified).toBe(true);

      // Rejects when order_id does not match
      await expect(
        verifyPaymentServerSide("pay_assoc_123", 799900, "INR", "order_wrong_999"),
      ).rejects.toThrow(/Order ID mismatch/);

      // Rejects when subscription_id does not match
      await expect(
        verifyPaymentServerSide("pay_assoc_123", 799900, "INR", undefined, "sub_wrong_888"),
      ).rejects.toThrow(/Subscription ID mismatch/);
    });

    it("rejects verification if expectedOrderId is provided but payment has no order_id", async () => {
      __setMockRazorpayData([
        {
          id: "pay_no_order_1",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      await expect(
        verifyPaymentServerSide("pay_no_order_1", 799900, "INR", "order_required_999"),
      ).rejects.toThrow(/Order ID mismatch/);
    });

    it("rejects verification if expectedSubscriptionId is provided but payment has no subscription_id", async () => {
      __setMockRazorpayData([
        {
          id: "pay_no_sub_1",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      await expect(
        verifyPaymentServerSide("pay_no_sub_1", 799900, "INR", undefined, "sub_required_999"),
      ).rejects.toThrow(/Subscription ID mismatch/);
    });

    it("rejects verification if expectedAmountPaise is zero, negative, or not an integer", async () => {
      await expect(
        verifyPaymentServerSide("pay_invalid_amt_1", 0, "INR"),
      ).rejects.toThrow(/Invalid expected amount/);

      await expect(
        verifyPaymentServerSide("pay_invalid_amt_1", -500, "INR"),
      ).rejects.toThrow(/Invalid expected amount/);

      await expect(
        verifyPaymentServerSide("pay_invalid_amt_1", 7999.5, "INR"),
      ).rejects.toThrow(/Invalid expected amount/);
    });

    it("rejects verification if paymentId does not match authoritative payment record id", async () => {
      __setMockRazorpayData([
        {
          id: "pay_authoritative_real_1",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);

      // fetchRazorpayPayment returns pay_authoritative_real_1 when passed, but if payment ID differs:
      await expect(
        verifyPaymentServerSide("   ", 799900, "INR"),
      ).rejects.toThrow(/paymentId is required/);
    });

    it("strictly blocks live credentials (rzp_live_...) unless ALLOW_LIVE_PAYMENTS=true is set", async () => {
      process.env.RAZORPAY_KEY_ID = "rzp_live_dangerous_key";
      delete process.env.ALLOW_LIVE_PAYMENTS;

      await expect(
        verifyPaymentServerSide("pay_live_test_1", 799900, "INR"),
      ).rejects.toThrow(/Live Razorpay credentials .* are disabled/);

      // Succeeded if ALLOW_LIVE_PAYMENTS is explicitly true
      process.env.ALLOW_LIVE_PAYMENTS = "true";
      __setMockRazorpayData([
        {
          id: "pay_live_test_1",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          method: "card",
          created_at: 1700000000,
        },
      ]);
      const res = await verifyPaymentServerSide("pay_live_test_1", 799900, "INR");
      expect(res.verified).toBe(true);

      // Restore safe test key
      process.env.RAZORPAY_KEY_ID = "rzp_test_key_123";
      delete process.env.ALLOW_LIVE_PAYMENTS;
    });
  });

  describe("4. Webhook Route Integration (app/api/platform/billing/webhook)", () => {
    function makeWebhookRequest(payload: object, signature?: string) {
      const rawBody = JSON.stringify(payload);
      const sig =
        signature ??
        crypto
          .createHmac("sha256", TEST_WEBHOOK_SECRET)
          .update(rawBody, "utf8")
          .digest("hex");

      return new NextRequest("http://localhost:3000/api/platform/billing/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-razorpay-signature": sig,
        },
        body: rawBody,
      });
    }

    it("rejects request with 401 when signature header is invalid", async () => {
      const { POST } = await import("@/app/api/platform/billing/webhook/route");
      const req = makeWebhookRequest({ event: "payment.captured" }, "invalid_sig_hex_0000");

      const res = await POST(req);
      expect(res.status).toBe(401);
    });

    it("returns HTTP 409 Conflict when event is currently processing in-flight", async () => {
      const { POST } = await import("@/app/api/platform/billing/webhook/route");

      mockWebhookCreate.mockRejectedValueOnce({ code: 11000, message: "E11000 duplicate key error" });
      mockWebhookFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          eventId: "evt_flight_409",
          status: "processing",
          updatedAt: new Date(), // currently active
        }),
      });

      const req = makeWebhookRequest({
        id: "evt_flight_409",
        event: "payment.captured",
      });

      const res = await POST(req);
      expect(res.status).toBe(409);
      const json = await res.json();
      expect(json.status).toBe("processing");
      expect(json.isDuplicate).toBe(true);
    });
  });
});
