/** F55: the finance print page shows only the company's own details. What is not on file is left out, never made up. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const db = vi.hoisted(() => ({ invoice: {} as any, org: null as any, bank: null as any, orgQuery: null as any, bankQuery: null as any }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "u1", tenantId: "acme", role: "finance" } })) }));
vi.mock("@/lib/db", () => ({ default: vi.fn() }));
vi.mock("@/models/sales/Customer", () => ({ default: {} }));
vi.mock("@/models/finance/Invoice", () => ({ default: { findOne: () => ({ populate: () => ({ lean: async () => db.invoice }) }) } }));
vi.mock("@/models/admin/Organization", () => ({ default: { findOne: (q: any) => { db.orgQuery = q; return { lean: async () => db.org }; } } }));
vi.mock("@/models/finance/BankAccount", () => ({ default: { findOne: (q: any) => { db.bankQuery = q; return { lean: async () => db.bank }; } } }));
vi.mock("@/components/accounting/PrintToolbar", () => ({ PrintToolbar: () => null }));

import InvoicePrintPage from "@/app/sales/invoices/print/[id]/page";
import { InvoiceTemplate } from "@/components/accounting/InvoiceTemplate";

const INVENTED = /HDFC|50200012345678|Main Branch|27AABCU9603R1ZM|9999999999|billing@|Aupulens|Pune|27-MAHARASHTRA|digitally signed|Thank you for shopping|Terms and Conditions|All disputes|undefined|null/i;
const page = async () => renderToStaticMarkup(await InvoicePrintPage({ params: Promise.resolve({ id: "i1" }) }));

beforeEach(() => {
  db.invoice = { name: "INV-1", moveType: "out_invoice", amountTotal: 1180, amountUntaxed: 1000, amountTax: 180, amountResidual: 680, invoiceLines: [], partnerId: { header: { name: "Buyer" }, address_tab: { state_name: "Kerala" } } };
  db.org = { name: "Acme Traders", settings: { gstin: "29ABCDE1234F1Z5", addressLine1: "12 MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001" } };
  db.bank = { accountName: "Acme Current", accountNumber: "12340001", bankName: "Canara Bank", ifsc: "CNRB0000123", upiId: "acme@cnrb" };
});

describe("F55 finance invoice print", () => {
  it("prints the company's own address, GSTIN, main bank and a real UPI code", async () => {
    const html = await page();
    for (const s of ["Acme Traders", "12 MG Road, Bengaluru, Karnataka, 560001", "29ABCDE1234F1Z5", "Canara Bank", "12340001", "CNRB0000123", "Kerala", "data:image/png"]) expect(html).toContain(s);
    expect(html).not.toMatch(INVENTED);
    expect(db.orgQuery).toEqual({ subdomain: "acme" });
    expect(db.bankQuery).toMatchObject({ tenantId: "acme", isPrimary: true });
  });

  it("leaves out everything a new company has not filled in", async () => {
    db.org = { name: "Acme Traders", settings: {} };
    db.bank = null;
    db.invoice.partnerId.address_tab = {};
    const html = await page();
    expect(html).not.toMatch(INVENTED);
    expect(html).not.toMatch(/Bank Details|Pay using UPI|Place of Supply|Notes:/);
  });

  it("prints the invoice's own note", async () => {
    db.invoice.narration = "Deliver to gate 2";
    expect(await page()).toMatch(/Notes:.*Deliver to gate 2/);
  });

  it("has no UPI code on a foreign or fully paid invoice, and never puts our bank on a vendor's bill", async () => {
    db.invoice.currencyId = "USD";
    expect(await page()).not.toContain("Pay using UPI");
    db.invoice = { ...db.invoice, currencyId: "INR", amountResidual: 0 };
    expect(await page()).not.toContain("Pay using UPI");
    db.invoice = { ...db.invoice, moveType: "in_invoice", amountResidual: 680 };
    expect(await page()).not.toMatch(/Canara|Pay using UPI/);
  });

  it("the live preview, which has no company, prints no invented seller", () => {
    expect(renderToStaticMarkup(<InvoiceTemplate data={{ name: "Draft", invoiceLines: [] }} />)).not.toMatch(INVENTED);
  });
});
