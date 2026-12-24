/** F52: a foreign sales invoice prints in its own currency, on every template and on the finance print page. */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ACTIVE_TEMPLATE_DEFINITIONS, buildTemplateContext, renderInvoiceTemplate } from "@/lib/invoiceTemplates";
import { InvoiceTemplate } from "@/components/accounting/InvoiceTemplate";

const context = (currencyId?: string) => buildTemplateContext({
  invoice: {
    number: "INV-1", invoiceDate: "2026-12-10", dueDate: "2027-01-10", status: "partially_paid", currencyId, roundOff: true,
    lineItems: [{ name: "Lens", qty: 1, unitPrice: 123456.4, discount: 0, taxRate: 0 }],
    additionalCharges: [{ name: "Freight", amount: 150 }], extraDiscount: 10,
    payments: [{ amount: 40, date: "2026-12-11", mode: "Bank" }],
  },
  settingsDoc: null,
  company: { name: "Seller" },
  bank: { accountName: "Current", upiId: "seller@upi" },
});
const RUPEE = /₹|&#8377;|Rupees|Paise/;

describe("F52 printed invoices", () => {
  it.each(["USD", "eur"])("prints %s amounts and words, never rupees, on every template", async (currency) => {
    const ctx = await context(currency);
    const code = currency.toUpperCase();
    for (const def of ACTIVE_TEMPLATE_DEFINITIONS) {
      const html = renderInvoiceTemplate(def, ctx);
      expect(html, def.key).not.toMatch(RUPEE);
      expect(html, def.key).toContain(`${code}&nbsp;40.00`);
      expect(html, def.key).toContain(`${code}&nbsp;1,23,`);
    }
    expect(ctx.amountInWords).toBe(`${code} One Lakh Twenty Three Thousand Five Hundred Ninety Six Only`);
    // A UPI code can only ask for rupees.
    expect(ctx.upiQrDataUrl).toBeNull();
  });

  it.each([undefined, "INR"])("keeps a rupee invoice as it was (currency %s)", async (currency) => {
    const ctx = await context(currency);
    for (const def of ACTIVE_TEMPLATE_DEFINITIONS) expect(renderInvoiceTemplate(def, ctx)).toContain("&#8377;&nbsp;1,23,456.40");
    expect(ctx.amountInWords).toBe("One Lakh Twenty Three Thousand Five Hundred Ninety Six Rupees Only");
    expect(ctx.upiQrDataUrl).toMatch(/^data:image/);
  });

  it("prints the finance invoice page in the document's currency", () => {
    const page = (currencyId?: string) => renderToStaticMarkup(<InvoiceTemplate data={{ name: "F-1", currencyId, amountTotal: 105.5, amountUntaxed: 105.5, invoiceLines: [] }} />);
    expect(page("USD")).toContain("USD One Hundred Five and 50/100 Only.");
    expect(page("USD")).not.toMatch(RUPEE);
    expect(page()).toContain("INR One Hundred And Five Rupees Only.");
  });
});
