/** JRN-01..04 (§61.12.7): what the journal form shows for an account, and the pure rules behind it. No DB. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { JournalEntryPopupContent } from "@/components/accounting/JournalEntryPopupContent";
import { JournalViewTabs, RecurringSchedules } from "@/components/accounting/JournalViews";
import { AdjustmentFields, JournalEffect, JournalPartyField } from "@/components/accounting/JournalFormFields";
import { fillFromRun } from "@/components/accounting/JournalSentenceBox";
import { fillOtherSide, journalAdjustment, journalDifference, journalEffect, linePartyType, putDifferenceOn, typeAmount, needsAdjustment, reversalDay, reverseOnProblem, splitReversal } from "@/lib/finance/journalForm";
import { applyOldestFirst, documentOffer, typedMinor } from "@/lib/finance/moneyEntryForm";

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

describe("JRN-03 effect line and Reverse on", () => {
  const payables = { name: "Trade payables", accountClass: "trade_payable", party: "Sharma Traders" };

  it("says what the entry does in plain English", () => {
    expect(journalEffect([{ ...payables, debit: 1000 }, { name: "Other income", accountClass: "other_income", credit: 1000 }]))
      .toEqual(["You owe Sharma Traders ₹1,000.00 less.", "Other income goes up by ₹1,000.00."]);
    expect(journalEffect([{ name: "Trade receivables", accountClass: "trade_receivable", party: "Acme", debit: 0.1 }, { name: "Rent", accountClass: "other_expense", credit: 0.1 }]))
      .toEqual(["Acme owes you ₹0.10 more.", "Rent goes down by ₹0.10."]);
  });

  it("does not guess: an unbalanced entry and an account with no class are said plainly", () => {
    expect(journalEffect([{ ...payables, debit: 1000 }, { name: "Rent", accountClass: "other_expense", credit: 900 }])).toEqual(["Debits and credits differ by ₹100.00, so this cannot post yet."]);
    expect(journalEffect([{ name: "Old account", debit: 5 }, { name: "Rent", accountClass: "other_expense", credit: 5 }])[0]).toMatch(/effect is not known/);
    expect(renderToStaticMarkup(<JournalEffect lines={[]} />)).toBe("");
  });

  it("keeps the reversal date of a sentence, and never moves a date that has gone by", () => {
    expect(splitReversal("Accrue November electricity ₹7,00,000, reverse it on 1 December.")).toEqual({ text: "Accrue November electricity ₹7,00,000", reversal: "1 December" });
    expect(splitReversal("Accrue ₹45,000 audit fee")).toEqual({ text: "Accrue ₹45,000 audit fee", reversal: null });
    const now = new Date("2026-12-24T06:00:00Z");
    expect(reversalDay("1 December", "2026-11-30", now)).toBe("2026-12-01");
    expect(reversalDay("1 January", "2026-12-24", now)).toBe("2027-01-01");
    expect(reversalDay("1 December", "2026-12-24", now)).toBe("2026-12-01"); // shown as a problem, not pushed to 2027
    expect(reversalDay("the March entry", "2026-12-24", now)).toBeNull();
    expect(reverseOnProblem("2026-12-01", "2026-12-24")).toMatch(/after the entry's date \(24\/12\/2026\)/);
    expect(reverseOnProblem("2026-02-30", "2026-01-01")).toMatch(/not a valid date/);
    expect(reverseOnProblem("2026-12-24", "2026-12-24", true)).toBeNull();
  });

  it("does not fill the form when the reversal date cannot be read", () => {
    const run = { _id: "r", draft: { date: "2026-12-24" }, preview: { lines: [{ accountId: "a", debitMinor: 100, creditMinor: 0 }, { accountId: "b", debitMinor: 0, creditMinor: 100 }] } };
    expect(fillFromRun(run, "Accrue", "whenever")).toEqual({ problem: expect.stringMatching(/whenever/) });
    expect(fillFromRun(run, "Accrue", null)).toMatchObject({ fill: { date: "2026-12-24", lineIds: [{ debit: 1, credit: 0 }, { debit: 0, credit: 1 }] } });
    expect(fillFromRun({ _id: "r" }, "Accrue", null)).toHaveProperty("problem");
  });
});

describe("JRN-03/04 screen parts", () => {
  it("a new entry shows the sentence box, Reverse on and the adjustment switch; a posted one shows the reverse panel instead", () => {
    const form = (status: string, extra: object = {}) => renderToStaticMarkup(
      <JournalEntryPopupContent formData={{ _id: "j1", status, header: { date: "2026-12-24" }, lineIds: [{ accountId: "", debit: 0, credit: 0 }], ...extra }} setFormData={() => {}} isViewOnly={status === "posted"} onReversed={() => {}} />,
    );
    const draft = form("draft", { reverseOn: "2026-12-01" });
    for (const text of ["Describe the entry", "Reverse on (optional)", "must be after the entry", "Adjustment"]) expect(draft).toContain(text);
    expect(draft).not.toContain("Reverse now");
    const posted = form("posted", { reverseOn: "2027-01-05" });
    expect(posted).toContain("Reverses on 05/01/2027.");
    expect(posted).toContain("Cancel the planned reversal");
    expect(posted).not.toContain("Describe the entry");
    expect(form("posted", { isReversed: true })).toContain("has been reversed");
  });

  it("the list has its four views, opens on Needs action, and says when no schedule exists", () => {
    const tabs = renderToStaticMarkup(<JournalViewTabs view="action" onChange={() => {}} />);
    expect(tabs).toMatch(/aria-pressed="true"[^>]*>Needs action</);
    for (const label of ["All", "Templates", "Recurring"]) expect(tabs).toContain(`>${label}<`);
    expect(readFileSync("app/finance/accounting/journal-entries/page.tsx", "utf8")).toContain('useState<JournalView>("action")');
    expect(renderToStaticMarkup(<RecurringSchedules schedules={[]} onChanged={() => {}} />)).toContain("No recurring schedules");
  });
});

describe("JRN-06 fill the other side", () => {
  const cls = (l: any) => l.accountId;
  const fill = (lines: any[]) => fillOtherSide(lines, true, cls);
  const type = (lines: any[], i: number, side: "debit" | "credit", v: number) => fill(lines.map((l, n) => (n === i ? typeAmount(l, side, v) : l)));
  const blank = (accountId = "other_expense") => ({ accountId, debit: 0, credit: 0 });
  const start = () => type(type([blank(), blank(), blank("bank")], 0, "debit", 40000), 1, "debit", 15000);

  it("EXP-AT-022: the blank line takes 55,000 credit marked Auto, and follows the first debit to 65,000", () => {
    expect(start()[2]).toMatchObject({ credit: 55000, debit: 0, auto: "credit", accountId: "bank" });
    const next = type(start(), 0, "debit", 50000);
    expect(next[2]).toMatchObject({ credit: 65000, auto: "credit" });
    expect(journalDifference(next)).toBe(0);
  });

  it("EXP-AT-023: a typed 50,000 stays when a debit changes and the difference shows; clearing it brings Auto back", () => {
    const typed = type(start(), 2, "credit", 50000);
    const changed = type(typed, 0, "debit", 45000);
    expect(changed[2]).toMatchObject({ credit: 50000, auto: undefined });
    expect(journalDifference(changed)).toBe(10000_00);
    expect(type(changed, 2, "credit", 0)[2]).toMatchObject({ credit: 60000, auto: "credit" });
    expect(putDifferenceOn(changed, 2)[2]).toMatchObject({ credit: 60000 });
    expect(putDifferenceOn(changed, 0)[0]).toMatchObject({ debit: 35000 });

    const html = renderToStaticMarkup(<JournalEntryPopupContent formData={{ status: "draft", lineIds: changed }} setFormData={() => {}} />);
    for (const text of ["Credits are short by ₹10,000.00", "Put it on this line", "Add a line for it", "Fill the other side"]) expect(html).toContain(text);
    expect(readFileSync("app/finance/accounting/journal-entries/page.tsx", "utf8")).toContain("disabled={isSubmitting || difference !== 0}");
  });

  it("never fills a GST or TDS line, never picks an account, and does nothing when switched off", () => {
    expect(type([blank(), blank("tax_input")], 0, "debit", 100)[1]).toMatchObject({ debit: 0, credit: 0 });
    expect(type([blank(), blank("bank"), blank("tax_output")], 0, "debit", 100).map((l) => l.credit)).toEqual([0, 100, 0]);
    expect(type([blank(), blank("")], 0, "debit", 0.1)[1]).toMatchObject({ accountId: "", credit: 0.1 });
    const off = [typeAmount(blank(), "debit", 100), blank("bank")];
    expect(fillOtherSide(off, false, cls)).toBe(off);
  });
});

describe("JRN-05/07 the document a journal really is", () => {
  const l = (accountClass: string, debit: number, credit: number, partnerId = "", accountId = accountClass) => ({ accountId, accountClass, partnerId, debit, credit });

  it("names payment, receipt, transfer and refunds from the bank side and the party", () => {
    expect(documentOffer([l("trade_payable", 500, 0, "v"), l("bank", 0, 500)])).toEqual({ kind: "payment_made", party: { type: "vendor", id: "v" }, bankAccountId: "bank", amountMinor: 500_00 });
    expect(documentOffer([l("bank", 500, 0), l("trade_receivable", 0, 500, "c")])).toMatchObject({ kind: "payment_received", party: { type: "customer", id: "c" } });
    expect(documentOffer([l("bank", 500, 0, "", "b2"), l("cash", 0, 500, "", "b1")])).toEqual({ kind: "bank_transfer", bankAccountId: "b1", toAccountId: "b2", amountMinor: 500_00 });
    expect(documentOffer([l("bank", 5, 0), l("trade_payable", 0, 5, "v")])).toEqual({ refund: "vendor" });
    expect(documentOffer([l("trade_receivable", 5, 0, "c"), l("bank", 0, 5)])).toEqual({ refund: "customer" });
  });

  it("offers nothing for an unfinished, mixed, two-party or unbalanced journal", () => {
    for (const lines of [
      [l("trade_payable", 5, 0), l("bank", 0, 5)],
      [l("trade_payable", 5, 0, "v"), l("bank", 0, 4)],
      [l("trade_payable", 5, 0, "v"), l("other_expense", 1, 0), l("bank", 0, 6)],
      [l("trade_payable", 5, 0, "v"), l("trade_payable", 5, 0, "w"), l("bank", 0, 10)],
      [l("other_expense", 5, 0), l("bank", 0, 5)],
    ]) expect(documentOffer(lines)).toBeNull();
  });

  it("spreads oldest first and reads typed money exactly", () => {
    expect(applyOldestFirst([7080000, 4720000], 10000000)).toEqual([7080000, 2920000]);
    expect([typedMinor("1,00,000.5"), typedMinor("0.29"), typedMinor("1.234"), typedMinor("-5"), typedMinor("")]).toEqual([10000050, 29, null, null, null]);
  });
});
