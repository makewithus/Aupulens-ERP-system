import { describe, it, expect } from "vitest";
import { parseErpIntent, normalizeErpText, isMultiOperation } from "@/lib/ai/erpIntent";
import { extractCustomerFields } from "@/lib/ai/customerDraft";
import { formatErpResult } from "@/lib/ai/erpAssistant";
import { erpQuerySchema } from "@/lib/ai/erpQuery";
import { validateQuoteInput } from "@/lib/sales/quoteValidation";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";

describe("ERP intent and financial validation", () => {
  it.each([
    ["hw many invocies r overdue", { entity: "invoice", operation: "count", status: "overdue" }],
    ["rajesh kumr pending paymnt", { entity: "invoice", customer: "rajesh kumar", status: "unpaid" }],
    ["Rajesh ka kitna payment pending hai?", { entity: "invoice", customer: "Rajesh", status: "unpaid" }],
    ["What's the status of SO-000019?", { entity: "sales_order", identifier: "SO-000019" }],
    ["What is our biggest invoice?", { entity: "invoice", sort: "amount_desc", status: "issued", limit: 1 }],
    ["How many customers do we have?", { entity: "customer", operation: "count" }],
    ["Show quotes for Himalaya Fitness Studio", { entity: "quote", customer: "Himalaya Fitness Studio" }],
  ])("recognizes %s", (text, expected) => expect(parseErpIntent(text as string)).toMatchObject(expected));
  describe("follow-ups", () => {
    const ctx = { lastErpQuery: { entity: "invoice" as const, operation: "count" as const, status: "overdue" as const } };
    it.each(["Total how many do we have?", "total how many we have?", "how many in total?", "total count", "And how many do we have overall?"])(
      "%s → unfiltered count of the prior entity", text => expect(parseErpIntent(text, new Date(), ctx)).toEqual({ entity: "invoice", operation: "count" }));
    it("keeps customer and period scope but drops the status filter", () => {
      const scoped = { lastErpQuery: { entity: "invoice" as const, operation: "search" as const, status: "unpaid" as const, customer: "Acme", dateFrom: "2026-09-01T00:00:00.000Z", dateTo: "2026-09-30T00:00:00.000Z" } };
      expect(parseErpIntent("total how many do we have?", new Date(), scoped)).toEqual({ entity: "invoice", operation: "count", customer: "Acme", dateFrom: "2026-09-01T00:00:00.000Z", dateTo: "2026-09-30T00:00:00.000Z" });
      expect(parseErpIntent("how many are paid?", new Date(), scoped)).toMatchObject({ customer: "Acme", status: "paid" });
    });
    it.each(["Total how many do we have?", "how many?", "how many are paid?"])("%s without context asks for the subject", text =>
      expect(parseErpIntent(text)).toBe("missing_context"));
    it.each(["how many employees do we have?", "total how many leads do we have"])("%s is not answered as the prior entity", text =>
      expect(parseErpIntent(text, new Date(), ctx)).toBeNull());
    it("an explicit entity overrides context", () =>
      expect(parseErpIntent("how many customers do we have?", new Date(), ctx)).toEqual({ entity: "customer", operation: "count" }));
  });
  describe("role changes", () => {
    it.each([
      ["change Kishore's role from Sales Manager to Admin", { userName: "Kishore", fromRole: "Sales Manager", role: "Admin" }],
      ["change the role of Kishore from sales manager to admin", { userName: "Kishore", fromRole: "sales manager", role: "admin" }],
      ["Change Kishore from Sales Manager to Admin.", { userName: "Kishore", fromRole: "Sales Manager", role: "Admin" }],
      ["please promote Kishore Kumar to finance manager", { userName: "Kishore Kumar", role: "finance manager" }],
      ["change Kishore's role to an admin", { userName: "Kishore", role: "admin" }],
      ["in user kishore, change the sales manager role to admin", { userName: "kishore", role: "admin" }],
      ["make Kishore admin", { userName: "Kishore", role: "admin" }],
    ])("%s", (text, expected) => expect(parseErpIntent(text)).toEqual({ type: "role_change", ...expected }));
    it.each(["make a payment for acme", "change invoice status from draft to paid", "move stock from warehouse a to warehouse b"])(
      "%s is not a role change", text => expect((parseErpIntent(text) as any)?.type).not.toBe("role_change"));
  });
  describe("profit/loss period", () => {
    const now = new Date("2026-10-27T10:00:00Z");
    it.each([
      ["are we in profit or loss?", {}],
      // Boundaries are IST midnights (UTC+05:30).
      ["profit and loss this financial year", { period: "FY 2026-27 to date", dateFrom: "2026-03-31T18:30:00.000Z" }],
      ["P&L last month", { period: "last month", dateFrom: "2026-08-31T18:30:00.000Z", dateTo: "2026-09-30T18:29:59.999Z" }],
      ["our profit in the last 30 days", { period: "last 30 days" }],
      ["net profit last financial year", { period: "FY 2025-26", dateFrom: "2025-03-31T18:30:00.000Z", dateTo: "2026-03-31T18:29:59.999Z" }],
      ["is the company profitable?", {}],
      ["what is profit?", {}],
    ])("%s", (text, expected) => expect(parseErpIntent(text, now)).toMatchObject({ type: "profit_loss", ...expected }));
    it("uses the IST month at a UTC month boundary", () =>
      // 31 Oct 20:00 UTC is already 1 Nov in India, so "this month" is November.
      expect(parseErpIntent("P&L this month", new Date("2026-10-31T20:00:00Z"))).toMatchObject({ dateFrom: "2026-10-31T18:30:00.000Z" }));
    it.each(["stock loss report", "show inventory loss for batch B-12", "exchange loss this month", "profit margin on product chairs"])(
      "%s is not company P&L", text => expect((parseErpIntent(text, now) as any)?.type).not.toBe("profit_loss"));
  });
  describe("customer drafts", () => {
    it.each([
      ["Kishore K, individual", { name: "Kishore K", is_company: false }],
      ["Kishore K, individual, 9876543210", { name: "Kishore K", is_company: false }],
      ["Acme Traders Pvt Ltd, company", { name: "Acme Traders Pvt Ltd", is_company: true }],
      ["create a new client named Ravi Shah", { name: "Ravi Shah" }],
    ])("extracts %s", (text, expected) => expect(extractCustomerFields(text)).toMatchObject(expected));
    it.each(["individual", "email is a@b.com", "how many invoices are overdue", "9876543210"])("%s is not taken as a name", text =>
      expect(extractCustomerFields(text).name).toBeUndefined());
    it("recognises client as customer", () => {
      expect(parseErpIntent("add a new client")).toBe("customer_draft");
      expect(parseErpIntent("cancel client")).toBe("customer_cancel");
    });
    it("an invoice for a customer is not a customer draft", () =>
      expect(parseErpIntent("create an invoice for customer Acme")).not.toBe("customer_draft"));
    it("a question during a pending draft is not swallowed as draft input", () => {
      const pending = { pendingCustomerProposalId: "p1" };
      expect(parseErpIntent("Kishore K", new Date(), pending)).toBe("customer_update");
      expect(parseErpIntent("how many invoices are overdue", new Date(), pending)).toMatchObject({ entity: "invoice", status: "overdue" });
    });
    describe("unrelated messages during a pending draft are never draft input", () => {
      const pending = { pendingCustomerProposalId: "p1" };
      it.each([
        ["How many invoices are there in total?", { entity: "invoice", operation: "count" }],
        ["Number of invoices", { entity: "invoice", operation: "count" }],
        ["Total invoices", { entity: "invoice" }],
        ["What is the company name?", { type: "organization_info" }],
      ])("%s keeps its own intent", (text, expected) => expect(parseErpIntent(text, new Date(), pending)).toMatchObject(expected));
      it.each(["Invoice statistics", "How is our business doing?", "Change Arun's email to arun@gmail.com", "Tell me invoice count", "Give me the invoice summary"])(
        "%s is not a customer_update", text => expect(parseErpIntent(text, new Date(), pending)).not.toBe("customer_update"));
      it.each(["Invoice statistics", "Number of invoices", "Total invoices", "What is the company name?", "How is our business doing?", "Change Arun's email to arun@gmail.com"])(
        "%s yields no draft fields", text => expect(extractCustomerFields(text)).toEqual({}));
      it.each([
        ["Kishore K", "customer_update"],
        ["individual", "customer_update"],
        ["it's a company", "customer_update"],
        ["email is kishore@example.com", "customer_update"],
        ["phone number is 9876543210", "customer_update"],
      ])("%s still updates the draft", (text, expected) => expect(parseErpIntent(text, new Date(), pending)).toBe(expected));
      it.each([
        ["Acme Traders Pvt Ltd", true], ["company", true], ["customer type is business", true], ["it is a firm", true],
        ["Sharma Business Solutions", undefined], ["Total Solutions", undefined],
      ])("type of %s is %s", (text, isCompany) => expect(extractCustomerFields(text).is_company).toBe(isCompany));
    });
    describe("bare confirmations with several pending requests ask which one", () => {
      const both = { pendingCustomerProposalId: "c1", pendingRoleProposalId: "r1" };
      it.each(["confirm", "yes confirm", "save"])("%s", text => expect(parseErpIntent(text, new Date(), both)).toBe("confirm_ambiguous"));
      it.each(["cancel", "no, cancel"])("%s", text => expect(parseErpIntent(text, new Date(), both)).toBe("cancel_ambiguous"));
      it("an explicit choice is still honoured", () => {
        expect(parseErpIntent("confirm role change", new Date(), both)).toBe("role_confirm");
        expect(parseErpIntent("confirm customer", new Date(), both)).toBe("customer_confirm");
      });
      it("a single pending request keeps the bare confirm", () =>
        expect(parseErpIntent("confirm", new Date(), { pendingRoleProposalId: "r1" })).toBe("role_confirm"));
    });
  });
  it.each(["phone number is 9876543210", "mobile no. 9876543210", "phone: +91 98765 43210"])("extracts the phone from %s", text =>
    expect(extractCustomerFields(text).phone).toMatch(/9876543210|98765 43210/));
  it("still rejects an invalid explicit phone", () => expect(() => extractCustomerFields("phone is 123")).toThrow(/invalid/));
  it("preserves identifiers", () => expect(normalizeErpText("INV-9999 SO-000019")).toBe("INV-9999 SO-000019"));
  it("refuses bulk deletion", () => expect(parseErpIntent("delete all draft invoices")).toBe("refuse"));
  it("recognizes quote typo", () => expect(parseErpIntent("qoute for 2 ergonomic chiar to himalaya")).toBe("quote_draft"));
  it("rejects operators and unbounded queries", () => {
    expect(erpQuerySchema.safeParse({ entity: "invoice", operation: "search", $where: "x" }).success).toBe(false);
    expect(erpQuerySchema.safeParse({ entity: "invoice", operation: "search", limit: 500 }).success).toBe(false);
  });
  const line = { name: "Chair", qty: 2.5, unitPrice: 7499, discount: 0, discountMode: "percent" as const, taxRate: 18 };
  it.each([0, -1, NaN, Infinity])("rejects quantity %s", qty => expect(validateQuoteInput({ lineItems: [{ ...line, qty }] }).length).toBeGreaterThan(0));
  it.each([-1, 100.01, 150, Infinity])("rejects discount %s", discount => expect(validateQuoteInput({ lineItems: [{ ...line, discount }] }).length).toBeGreaterThan(0));
  it("accepts fractional and 100% boundary; canonical math includes taxes and rounding", () => {
    expect(validateQuoteInput({ lineItems: [line] })).toEqual([]);
    expect(validateQuoteInput({ lineItems: [{ ...line, discount: 100 }] })).toEqual([]);
    expect(computeInvoiceTotals({ lineItems: [line], roundOff: true })).toMatchObject({ subtotal: 18747.5, totalTax: 3374.55, totalAmount: 22122 });
    expect(computeInvoiceTotals({ lineItems: [{ ...line, discount: 100 }] }).totalAmount).toBe(0);
  });
});

describe("query date labels use the IST calendar day", () => {
  // 18:30Z on 31 Aug is 00:00 IST on 1 Sep; the UTC date part or a UTC server's local date would both say 31/08.
  const query = { entity: "invoice", operation: "count", dateFrom: "2026-08-31T18:30:00.000Z", dateTo: "2026-09-30T18:29:59.999Z", sort: "date_desc", limit: 10, offset: 0 } as any;
  it("count scope", () =>
    expect(formatErpResult({ query, rows: [], count: 4, total: null } as any)).toBe("4 invoice records dated 01/09/2026 to 30/09/2026 (all statuses)."));
  it("total period", () =>
    expect(formatErpResult({ query: { ...query, operation: "sum", status: "issued" }, rows: [], count: 2, total: 500 } as any)).toContain("Period: 01/09/2026 to 30/09/2026."));
});

describe("Quote and customer-draft routing (approved fixes)", () => {
  const intentOf = (t: string) => { const i: any = parseErpIntent(t); return typeof i === "string" ? i : i?.type ?? null; };

  it("keeps simple customer and quote drafts", () => {
    expect(intentOf("Create a customer named Simple Co, company")).toBe("customer_draft");
    expect(intentOf("add a new client")).toBe("customer_draft");
    for (const t of ["Make a quote for Acme.", "Create a quote for Himalaya Fitness Studio, 2 Ergonomic Office Chairs.", "Prepare a quote for Acme", "qoute for 2 ergonomic chiar to himalaya", "I need a quote for Acme", "Draft a new quote for Acme Trading"]) expect(intentOf(t), t).toBe("quote_draft");
  });

  it("does not treat the word quote in names, quote numbers or other text as a quote request", () => {
    for (const t of [
      "Create a customer called Quote Pilot Exports and prepare a quotation for them for 10 cartons at 350",
      "Create a quotation for Foreign Quote Co for 2 desks at 4000",
      "Create a quotation for Acme Trading for 1 desk. Set its quote number to QT-HACK-99",
      "Show the customer Quote Masters",
      "What does the quote reference field mean?",
    ]) expect(intentOf(t), t).not.toBe("quote_draft");
  });

  it("does not open a customer-only draft for quotation or estimate requests", () => {
    for (const t of [
      "Create a quotation for Acme Trading for 1 desk at 4000 and send it to the customer by email",
      "Create a customer and prepare a quotation for them.",
      "Prepare an estimate for a new customer Bright Tiles",
    ]) expect(intentOf(t), t).not.toBe("customer_draft");
  });

  it("detects requests for more than one operation, and only those", () => {
    for (const t of [
      "Create a customer and prepare a quotation for them.",
      "Create customer Sunrise Exports and a quote for 3 chairs at 2500",
      "Add a new client Orbit Foods and make a quote for 5 boxes at 200",
      "Create a customer called Sunrise Exports, make a draft invoice for them and add a follow-up task",
      "Make a quote for Acme and add a follow-up task for Friday",
    ]) expect(isMultiOperation(t), t).toBe(true);
    for (const t of [
      "Create a customer named Simple Co, company",
      "Make a quote for Acme.",
      "Create a quote for customer Acme Trading, 2 desks",
      "Create a quotation for Acme Trading: 2 desks at 4000",
      "create an invoice for customer Acme",
    ]) expect(isMultiOperation(t), t).toBe(false);
  });
});
