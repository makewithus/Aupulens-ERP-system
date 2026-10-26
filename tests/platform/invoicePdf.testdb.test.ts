/**
 * Opt-in, READ-ONLY check against the configured TESTING database:
 *   BILLING_DB_IT=1 npx vitest run tests/platform/invoicePdf.testdb.test.ts
 * Renders the existing UAT invoice in memory (the record is never modified) and a sandbox specimen.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { PDFParse } from "pdf-parse";

const RUN = process.env.BILLING_DB_IT === "1";

async function pdfText(bytes: Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: Buffer.from(bytes) });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

describe.skipIf(!RUN)("invoice PDFs (read-only, testing database)", () => {
  let buildPlatformInvoicePdf: typeof import("@/lib/platform/billing/invoicePdf").buildPlatformInvoicePdf;
  let PlatformInvoice: typeof import("@/models/platform/PlatformInvoice").default;
  let PlatformPayment: typeof import("@/models/platform/PlatformPayment").default;

  beforeAll(async () => {
    dotenv.config();
    if (!process.env.RAZORPAY_KEY_ID?.startsWith("rzp_test_")) throw new Error("Refusing to run without test-mode keys.");
    const connectDB = (await import("@/lib/db")).default;
    await connectDB();
    ({ buildPlatformInvoicePdf } = await import("@/lib/platform/billing/invoicePdf"));
    PlatformInvoice = (await import("@/models/platform/PlatformInvoice")).default;
    PlatformPayment = (await import("@/models/platform/PlatformPayment")).default;
  });

  afterAll(async () => {
    if (RUN) await mongoose.connection.close();
  });

  it("the UAT invoice with placeholder seller details renders as a specimen, and its totals match the captured payment", async () => {
    const invoice = await PlatformInvoice.findOne({ invoiceNumber: "AUP-INV-2026-00001" }).lean();
    expect(invoice).toBeTruthy();
    const payment = await PlatformPayment.findOne({ razorpayPaymentId: invoice!.razorpayPaymentId }).lean();
    expect(payment?.status).toBe("captured");
    expect(invoice!.amountPaise).toBe(payment!.amountPaise);
    expect(Math.round((invoice!.subtotal + invoice!.taxAmount) * 100)).toBe(invoice!.amountPaise);

    const text = await pdfText(await buildPlatformInvoicePdf(invoice as never));
    expect(text).toContain("SPECIMEN - NOT A TAX INVOICE");
    expect(text).not.toContain("TAX INVOICE / RECEIPT");
    expect(text).toContain("AUP-INV-2026-00001");
    expect(text).toContain("49,999");
  });

  it("an invoice issued without seller configuration (sandbox) has no GSTIN/PAN and is marked as a specimen", async () => {
    for (const k of ["PLATFORM_SELLER_LEGAL_NAME", "PLATFORM_SELLER_ADDRESS", "PLATFORM_SELLER_STATE", "PLATFORM_SELLER_GSTIN", "PLATFORM_SELLER_PAN"]) {
      delete process.env[k];
    }
    const { resolveSellerDetails } = await import("@/lib/platform/billing/invoiceService");
    const seller = resolveSellerDetails();
    const specimen = {
      invoiceNumber: "AUP-INV-SPECIMEN",
      tenantId: "specimen",
      razorpayPaymentId: "pay_specimen",
      planKey: "pro",
      planName: "Pro",
      billingCycle: "monthly",
      amount: 7999,
      amountPaise: 799900,
      subtotal: 6778.81,
      taxAmount: 1220.19,
      taxBreakdown: { cgst: 610.1, sgst: 610.09, rate: 18 },
      currency: "INR",
      status: "paid",
      billingPeriodStart: new Date("2026-11-01"),
      billingPeriodEnd: new Date("2026-12-01"),
      paidAt: new Date("2026-11-01"),
      customerDetails: { name: "Specimen Customer", email: "specimen@example.invalid", state: "Karnataka" },
      sellerDetails: seller.details,
      metadata: { sandbox: seller.sandbox },
    };
    const text = await pdfText(await buildPlatformInvoicePdf(specimen as never));
    expect(text).toContain("SPECIMEN - NOT A TAX INVOICE");
    expect(text).toContain("GSTIN: Not configured");
    expect(text).toContain("PAN: Not configured");
    expect(text).not.toContain("29AABCA1234F1Z5");
  });
});
