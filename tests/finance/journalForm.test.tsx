/** JRN-01..04 (§61.12.7): what the journal form shows for an account, and the pure rules behind it. No DB. */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AdjustmentFields, JournalPartyField } from "@/components/accounting/JournalFormFields";
import { journalAdjustment, linePartyType, needsAdjustment } from "@/lib/finance/journalForm";

const options = {
  customer: [{ _id: "c1", name: "Customer Co", partyType: "Customer" }],
  vendor: [{ _id: "v1", name: "Sharma Traders", partyType: "Vendor" }],
  employee: [],
};
const field = (props: object) =>
  renderToStaticMarkup(<JournalPartyField hasAccount accountClass="other_expense" partner="" options={options} failed={[]} onChange={() => {}} {...props} />);

describe("JRN-01/02 journal form", () => {
  it("EXP-AT-012: Rent shows no party field; Trade payables shows a required Vendor and Reason", () => {
    expect(field({ accountClass: "other_expense" })).toBe("");
    expect(field({ hasAccount: false })).toBe("");
    expect(needsAdjustment("other_expense")).toBe(false);

    const payables = field({ accountClass: "trade_payable" });
    expect(payables).toContain('aria-label="Vendor, required"');
    expect(field({ accountClass: "trade_payable", partner: "v1" })).toContain("Sharma Traders");
    expect(field({ accountClass: "trade_payable", partner: "c1" })).not.toContain("Customer Co");
    expect(needsAdjustment("trade_payable")).toBe(true);
    const adjust = renderToStaticMarkup(<AdjustmentFields on required reason="" onToggle={() => {}} onReason={() => {}} />);
    expect(adjust).toContain("Reason (required)");
    expect(adjust).toMatch(/role="switch"[^>]*disabled/);
  });

  it("asks a customer or an employee where the class says so, and says when a list did not load", () => {
    expect(field({ accountClass: "trade_receivable" })).toContain("Customer (required)");
    expect(linePartyType("employee_payable")).toBe("employee");
    expect(field({ accountClass: "trade_payable", failed: ["vendor"] })).toContain("vendor list did not load");
    expect(field({ accountClass: undefined })).toContain("this account has no class");
  });

  it("reads an adjustment from its fields, else from the older reference tag, and never a reason alone", () => {
    expect(journalAdjustment({ isAdjustment: true, adjustmentReason: " waived " })).toEqual({ isAdjustment: true, reason: "waived" });
    expect(journalAdjustment({ header: { ref: "Adjustment: opening correction" } })).toEqual({ isAdjustment: true, reason: "opening correction" });
    expect(journalAdjustment({ adjustmentReason: "waived" })).toEqual({ isAdjustment: false, reason: "" });
  });
});
