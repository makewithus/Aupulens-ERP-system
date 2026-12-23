import { describe, expect, it } from "vitest";
import { invoiceOutstandingInrExpression, invoiceTotalInrExpression } from "@/lib/sales/invoiceEligibility";
import { inr } from "@/lib/accounting/fxRate";
import fs from "node:fs";
import path from "node:path";

describe("F48 foreign-currency SalesInvoice readers", () => {
  it("converts foreign invoice amounts to INR via inr() and keeps INR unchanged", () => {
    expect(inr({ currencyId: "INR", exchangeRate: 1 }, 1000)).toBe(1000);
    expect(inr({ currencyId: "USD", exchangeRate: 84.5 }, 100)).toBe(8450);
    expect(inr({ currencyId: "USD", exchangeRate: 84.5 }, 100 - 40)).toBe(5070);
  });

  it("exposes INR Mongo expressions that multiply by exchangeRate for non-INR docs", () => {
    const totalJson = JSON.stringify(invoiceTotalInrExpression);
    const outJson = JSON.stringify(invoiceOutstandingInrExpression);
    expect(totalJson).toContain("$exchangeRate");
    expect(totalJson).toContain("$totalAmount");
    expect(outJson).toContain("$exchangeRate");
    expect(outJson).toContain("$payments");
  });

  it("includes currencyId and exchangeRate in erpQuery, twin graph, and receivables UI", () => {
    const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf8");
    expect(read("lib/ai/erpQuery.ts")).toContain("currencyId exchangeRate");
    expect(read("lib/twin/graph.ts")).toContain("currencyId exchangeRate");
    expect(read("app/finance/receivables/page.tsx")).toContain("inv.currencyId");
    expect(read("components/sales/invoices/InvoiceForm.tsx")).toContain("invoice-currency");
    expect(read("components/sales/payments/PaymentForm.tsx")).toContain("payment-fx-rate");
  });
});

