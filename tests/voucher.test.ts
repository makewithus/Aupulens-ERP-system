import { describe, expect, it } from "vitest";
import { voucherTotals } from "@/lib/voucher";

describe("voucherTotals", () => {
  it("balances without float drift", () => {
    const t = voucherTotals([{ debit: "0.1", credit: "" }, { debit: "0.2", credit: "" }, { debit: "", credit: "0.3" }]);
    expect(t).toEqual({ debit: 0.3, credit: 0.3, difference: 0, balanced: true });
  });
  it("reports the difference and ignores blank, negative or junk input", () => {
    const t = voucherTotals([{ debit: "1000", credit: "abc" }, { debit: "-50", credit: "750.5" }]);
    expect(t.difference).toBe(249.5);
    expect(t.balanced).toBe(false);
  });
  it("an empty voucher is not balanced", () => {
    expect(voucherTotals([{ debit: "", credit: "" }]).balanced).toBe(false);
  });
});
