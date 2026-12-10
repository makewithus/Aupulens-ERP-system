/**
 * INT-06 Razorpay connector with a mocked fetch (never calls Razorpay): fetch/list/health use the connection's
 * key with Basic auth; settlement recon rows page and normalize into fee.charged whose rule splits the GST out of
 * the fee (2,360 incl. 360 tax → 2,000 + 360; AC-INT-06c on a recorded shape, live file still to confirm).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { razorpay } from "@/lib/connect/connectors/razorpay";
import { ruleAmounts, ruleFor, type PostingRule } from "@/lib/connect/postingRules";

const ctx = { tenantId: "t", entityId: "t", connectionId: "c", credentials: { keyId: "rzp_test_k", keySecret: "s3cret" } };
const AUTH = `Basic ${Buffer.from("rzp_test_k:s3cret").toString("base64")}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const row = (i: number, extra: Record<string, unknown> = {}) => ({ entity_id: `pay_${i}`, type: "payment", amount: 11800000, fee: 236000, tax: 36000, settlement_id: "setl_1", settlement_utr: "UTR1", settled_at: 1765440000, ...extra });

afterEach(() => vi.unstubAllGlobals());

describe("Razorpay connector (INT-06)", () => {
  it("fetch reads the object with the connection's key; health is a real probe that reports failures", async () => {
    const f = vi.fn(async () => json({ id: "pay_1", entity: "payment", status: "captured", amount: 100, created_at: 1765350000 }));
    vi.stubGlobal("fetch", f);
    const obj = await razorpay.fetch!(ctx, { objectType: "payment", objectId: "pay_1" });
    expect(f.mock.calls[0]).toEqual(["https://api.razorpay.com/v1/payments/pay_1", { headers: { Authorization: AUTH } }]);
    expect(obj).toMatchObject({ objectType: "payment", objectId: "pay_1", occurredAt: "2025-12-10T07:00:00.000Z" });
    await expect(razorpay.fetch!(ctx, { objectType: "order", objectId: "o" })).rejects.toThrow(/cannot fetch/);

    expect(await razorpay.health!(ctx)).toMatchObject({ ok: true });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: {} }, 401)));
    expect(await razorpay.health!(ctx)).toMatchObject({ ok: false, detail: expect.stringMatching(/401/) });
    expect(await razorpay.health!({ ...ctx, credentials: {} })).toMatchObject({ ok: false, detail: expect.stringMatching(/key id and secret/) });
  });

  it("list pages collections by skip and reads recon rows for one day", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `pay_${i}`, status: "captured" }));
    vi.stubGlobal("fetch", vi.fn(async () => json({ items: full })));
    expect(await razorpay.list!(ctx, "payments")).toMatchObject({ next: "100" });

    const f = vi.fn(async (url: string) => json({ items: url.includes("skip=0") ? Array.from({ length: 100 }, (_, i) => row(i)) : [row(100), row(101, { type: "refund" })] }));
    vi.stubGlobal("fetch", f);
    const page = await razorpay.list!(ctx, "settlement_recon", "2025-12-11");
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      "https://api.razorpay.com/v1/settlements/recon/combined?year=2025&month=12&day=11&count=100&skip=0",
      "https://api.razorpay.com/v1/settlements/recon/combined?year=2025&month=12&day=11&count=100&skip=100",
    ]);
    expect(page.items).toHaveLength(102);
    expect(page.items[0]).toMatchObject({ objectType: "recon_row", objectId: "setl_1:payment:pay_0" });
    await expect(razorpay.list!(ctx, "settlement_recon")).rejects.toThrow(/YYYY-MM-DD/);
  });

  it("a recon payment row becomes fee.charged keyed by the payment; the rule posts 2,000 fee + 360 GST against 2,360 clearing", async () => {
    const nctx = { tenantId: "t", entityId: "t", connectionId: "c" };
    const [fee] = razorpay.normalize({ objectType: "recon_row", objectId: "setl_1:payment:pay_9", eventId: null, eventType: "recon_row.fetched", occurredAt: null, data: row(9) }, nctx);
    expect(fee).toMatchObject({ type: "fee.charged", source: { objectType: "payment", objectId: "pay_9" }, amountMinor: 236000, currency: "INR", occurredAt: "2025-12-11T08:00:00.000Z", fields: { taxMinor: 36000, settlementId: "setl_1", utr: "UTR1" } });
    const rule = ruleFor(fee) as PostingRule;
    expect(ruleAmounts(rule, fee)!.map((l) => [l.side, l.account, l.amountMinor])).toEqual([
      ["Dr", "conn.feeAccountId", 200000],
      ["Dr", "role.gst_input_pending_2b", 36000],
      ["Cr", "conn.clearingAccountId", 236000],
    ]);
    // A refund row and a row without a fee carry no fee event.
    expect(razorpay.normalize({ objectType: "recon_row", objectId: "x", eventId: null, eventType: "", occurredAt: null, data: row(1, { type: "refund" }) }, nctx)).toEqual([]);
    expect(razorpay.normalize({ objectType: "recon_row", objectId: "x", eventId: null, eventType: "", occurredAt: null, data: row(1, { fee: 0 }) }, nctx)).toEqual([]);
  });
});

describe("Outbound references (INT-07)", () => {
  it("every payment request names its invoice: notes refuse a missing id; UPI intents carry it as tr", async () => {
    const { invoiceRefNotes, assertInvoiceRef } = await import("@/lib/connect/sdk");
    const { buildUpiUri } = await import("@/lib/invoiceTemplates/helpers");
    const id = "6650f0c0a1b2c3d4e5f60718";
    expect(invoiceRefNotes(id, { invoice_id: "spoofed", invoice_number: "INV-1" })).toEqual({ invoice_id: id, invoice_number: "INV-1" });
    expect(() => invoiceRefNotes(undefined)).toThrow(/invoice id/);
    expect(() => assertInvoiceRef({})).toThrow(/notes.invoice_id/);
    expect(new URL(buildUpiUri("Acme", "acme@hdfc", 1180, "Invoice INV-1042", id)!.replace("upi://", "http://x/")).searchParams.get("tr")).toBe(id);
    expect(buildUpiUri("Acme", "acme@hdfc", 1180, "Invoice INV-1042")).not.toContain("tr=");
  });

  it("act refuses a link without an invoice and posts notes.invoice_id with reference_id", async () => {
    const f = vi.fn(async () => json({ id: "plink_1" }));
    vi.stubGlobal("fetch", f);
    await expect(razorpay.act!(ctx, { action: "payment_links.create", idempotencyKey: "k", input: { amountMinor: 100 } })).rejects.toThrow(/invoice id/);
    expect(f).not.toHaveBeenCalled();
    const out = await razorpay.act!(ctx, { action: "payment_links.create", idempotencyKey: "inv-6650f0c0a1b2c3d4e5f60718-1", input: { invoiceId: "6650f0c0a1b2c3d4e5f60718", invoiceNumber: "INV-1042", amountMinor: 11800000, currency: "INR" } });
    expect(out).toEqual({ ok: true, providerId: "plink_1" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.razorpay.com/v1/payment_links");
    expect(JSON.parse(String(init.body))).toMatchObject({ amount: 11800000, currency: "INR", reference_id: "inv-6650f0c0a1b2c3d4e5f60718-1", notes: { invoice_id: "6650f0c0a1b2c3d4e5f60718", invoice_number: "INV-1042" } });
  });
});
