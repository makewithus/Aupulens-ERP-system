/** F49: the rules the payment screen uses, and money labels in the document's own currency. */
import { describe, expect, it } from "vitest";
import { formatSalesCurrency } from "@/lib/sales/formatters";
import { numberToWords } from "@/lib/sales/invoiceMath";
import { autoApply, paymentRateProblem } from "@/lib/sales/paymentForm";

const inv = (_id: string, totalAmount: number, currencyId?: string, paid = 0) => ({ _id, totalAmount, currencyId, payments: paid ? [{ amount: paid }] : [] });

describe("F49 payment screen rules", () => {
  it("applies a receipt only to invoices in its own currency, the opened invoice first", () => {
    const list = [inv("a", 100, "USD"), inv("b", 500), inv("c", 300, "INR", 100), inv("d", 80, "usd")];
    expect(autoApply(list, "INR", 600)).toEqual({ b: "500.00", c: "100.00" });
    expect(autoApply(list, "USD", 120)).toEqual({ a: "100.00", d: "20.00" });
    expect(autoApply(list, "USD", 90, "d")).toEqual({ d: "80.00", a: "10.00" });
    expect(autoApply(list, "EUR", 90)).toEqual({});
  });

  it("asks for a foreign rate instead of borrowing one", () => {
    expect(paymentRateProblem("INR", "")).toBeNull();
    expect(paymentRateProblem("USD", "")).toMatch(/USD exchange rate/);
    expect(paymentRateProblem("USD", "1")).toMatch(/USD exchange rate/);
    expect(paymentRateProblem("USD", "-3")).toMatch(/USD exchange rate/);
    expect(paymentRateProblem("USD", "84.5")).toBeNull();
    expect(paymentRateProblem("BTN", "1")).toBeNull();
  });

  it("labels money in the document's currency", () => {
    expect(formatSalesCurrency(1234.5)).toBe("₹1,234.50");
    expect(formatSalesCurrency(1234.5, 2, "USD")).toBe("USD 1,234.50");
    expect(formatSalesCurrency(-5, 2, "usd")).toBe("-USD 5.00");
    expect(numberToWords(105.5)).toBe("One Hundred Five Rupees and Fifty Paise Only");
    expect(numberToWords(105.5, "USD")).toBe("USD One Hundred Five and 50/100 Only");
    expect(numberToWords(0, "USD")).toBe("USD Zero Only");
  });
});
