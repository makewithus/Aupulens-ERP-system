/**
 * PLT-12 (Cross-module 03 p. 15, D41) on the local disposable replica set (27183):
 * - Document Intelligence new docKinds: extract tier through llm.run (fake provider, zero vendor calls) →
 *   create_doc proposal for the kind's agent, approved through the kernel; unmatched items and kinds with
 *   no kernel doc type raise an inbox item instead.
 * - Business Twin: balances + open documents, scenarios as dry-run postEvent previews on a copy of the
 *   balances; nothing is posted.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import SaleOrder from "@/models/sales/SaleOrder";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AgentRun from "@/models/ai/AgentRun";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import { registerLlmProvider, type LlmProvider } from "@/lib/llm";
import { clearResidencyCache } from "@/lib/llm/routes";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import { postEvent } from "@/lib/accounting/postEvent";
import { decideProposal } from "@/lib/agents/proposals";
import { recordDocument } from "@/lib/docIntel/record";
import { simulateScenario, parseScenario, applyScenario } from "@/lib/twin/scenarios";
import { SALES_INVOICE_STATUS, DOCUMENT_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-plt12";
const USER = new mongoose.Types.ObjectId().toString();
const SALES = { kind: "user" as const, id: new mongoose.Types.ObjectId().toString(), role: "sales", name: "sales" };
const TODAY = "2026-12-14"; // a Monday
const next: unknown[] = [];
const fake: LlmProvider = {
  id: "azure-openai",
  capabilities: { strictTools: true, files: true, images: true, promptCache: false, batch: false },
  async run(req) {
    expect(req.tier).toBe("extract");
    return { output: next.shift(), toolCalls: [], usage: { input: 1, cachedInput: 0, output: 1 }, provider: "azure-openai", model: "fake-extract" };
  },
  async embed() { throw new Error("not used"); },
};
const ext = (o: Record<string, unknown>) => ({
  docKind: "customer_po", partyName: "", partyGstin: "", reference: "", documentDate: "2026-12-10", expectedDate: "", currency: "INR",
  lines: [], totalAmount: 0, confidence: 90, details: [], ...o,
});
const text = { kind: "text" as const, text: "scanned document text" };
let customerId: string;
let supplierId: string;
let productId: string;

describe.skipIf(!run)("PLT-12 Document Intelligence docKinds and Business Twin", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    Object.assign(process.env, { AZURE_OPENAI_CHAT_DEPLOYMENT: "gpt-in", AZURE_OPENAI_REGION: "centralindia", LLM_ENABLED_PROVIDERS: "" });
    clearResidencyCache();
    registerLlmProvider(fake);
    await Promise.all([AiActionProposal.init(), AiAttentionItem.init(), SaleOrder.init(), PurchaseOrder.init(), JournalEntry.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } });
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
    await seedPackAccountRoles(T, { userId: USER });
    const by = new mongoose.Types.ObjectId(USER);
    customerId = String((await Customer.create({ tenantId: T, createdBy: by, header: { name: "Acme Retail", displayName: "Acme Retail", is_company: true }, gstin: "27AAACA1111A1Z1" }))._id);
    supplierId = String((await Customer.create({ tenantId: T, createdBy: by, header: { name: "Bolt Supplies", displayName: "Bolt Supplies", is_company: true } }))._id);
    productId = String((await Product.create({ tenantId: T, createdBy: by, header: { name: "Widget A" }, tab_general_information: { type: "consu", default_code: "W-A" } }))._id);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  });

  it("a customer PO becomes a sales-desk create_doc proposal that drafts a sales order through the kernel on approval", async () => {
    next.push(ext({ partyName: "acme retail", reference: "CPO-77", lines: [{ description: "Widget A", sku: "", quantity: 4, unitPrice: 250, amount: 1000 }, { description: "Custom engraving", sku: "", quantity: 1, unitPrice: 180, amount: 180 }], totalAmount: 1180 }));
    const out = await recordDocument({ tenantId: T, userId: USER, fileName: "po.pdf", content: text });
    expect(out).toMatchObject({ docKind: "customer_po" });
    expect(out.proposalId).toBeTruthy();
    const p = await AiActionProposal.findById(out.proposalId).lean<any>();
    expect(p).toMatchObject({ agentId: "sales-desk", actionType: "create_doc", params: { docType: "sales.order" }, confidence: 0.9 });
    expect(p.params.data.orderLines[0].productId).toBe(productId);
    expect(p.params.data.orderLines[1].productId).toBeUndefined(); // free-text line kept
    expect(await AgentRun.countDocuments({ tenantId: T, agentId: "doc-intel", tier: "extract", ok: true })).toBe(1);
    expect(await ExtractedDocument.countDocuments({ tenantId: T, docType: "customer_po" })).toBe(1);
    expect(await SaleOrder.countDocuments({ tenantId: T })).toBe(0); // nothing until a person approves

    await decideProposal({ tenantId: T, proposalId: out.proposalId!, decision: "approve", actor: SALES });
    const so = await SaleOrder.findOne({ tenantId: T }).lean<any>();
    expect(so).toMatchObject({ status: DOCUMENT_STATUS.DRAFT, otherInfo: { clientOrderRef: "CPO-77" } });
    expect(String(so.header.partnerId)).toBe(customerId);
  });

  it("a quotation with an unknown product and kinds without a kernel doc type raise inbox items, never a proposal", async () => {
    next.push(ext({ docKind: "quotation", partyName: "Bolt Supplies", lines: [{ description: "Mystery part", sku: "", quantity: 1, unitPrice: 10, amount: 10 }] }));
    const q = await recordDocument({ tenantId: T, userId: USER, fileName: "q.pdf", content: text, declared: "quotation" });
    expect(q.proposalId).toBeUndefined();
    const qi = await AiAttentionItem.findById(q.attentionItemId).lean<any>();
    expect(qi).toMatchObject({ kind: "exception", workflowId: "buyer", module: "procurement" });
    expect(qi.why).toContain('"Mystery part"');

    next.push(ext({ docKind: "resume", partyName: "R. Iyer", details: [{ key: "skills", value: "Tally, GST" }] }));
    const r = await recordDocument({ tenantId: T, userId: USER, fileName: "cv.pdf", content: text });
    expect(r.proposalId).toBeUndefined();
    expect(await AiAttentionItem.findById(r.attentionItemId).lean()).toMatchObject({ workflowId: "hr-ops", module: "hr" });
  });

  it("a supplier quotation with matched items drafts a purchase order for the buyer agent", async () => {
    next.push(ext({ docKind: "quotation", partyName: "Bolt Supplies", lines: [{ description: "", sku: "W-A", quantity: 10, unitPrice: 90, amount: 900 }] }));
    const q = await recordDocument({ tenantId: T, userId: USER, fileName: "q2.pdf", content: text });
    expect(await AiActionProposal.findById(q.proposalId).lean()).toMatchObject({ agentId: "buyer", params: { docType: "purchase.order", data: { partnerId: supplierId } } });
  });

  it("Business Twin: scenarios are dry-run postings on a copy of the balances", async () => {
    const bank = await Account.findOne({ tenantId: T, code: "110210" }).lean<any>();
    const capital = await Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean<any>() ?? await Account.findOne({ tenantId: T, element: "equity", isPosting: true }).lean<any>();
    const posted = await postEvent({ tenantId: T, actor: { kind: "user", id: USER } }, {
      type: "journal.manual.posted", docId: "cap-1", occurredAt: new Date("2026-12-01T12:00:00+05:30"),
      payload: { lines: [{ accountId: String(bank._id), debit: 500000 }, { accountId: String(capital._id), credit: 500000 }] },
    });
    expect(posted.ok).toBe(true);
    // AR ₹1,18,000 due 24 Dec; open PO ₹40,000 ordered 1 Dec (expected 31 Dec); open SO ₹20,000 ordered 1 Dec.
    await SalesInvoice.collection.insertOne({ tenantId: T, number: "INV-T1", customerId: new mongoose.Types.ObjectId(customerId), status: SALES_INVOICE_STATUS.SAVED, dueDate: new Date("2026-12-24T06:30:00Z"), totalAmount: 118000, taxableAmount: 100000, payments: [] });
    await PurchaseOrder.collection.insertOne({ tenantId: T, name: "PO-T1", partnerId: new mongoose.Types.ObjectId(supplierId), status: DOCUMENT_STATUS.APPROVED, dateOrder: new Date("2026-12-01T06:30:00Z"), totals: { amountTotal: 40000 }, orderLines: [] });
    await SaleOrder.collection.insertOne({ tenantId: T, header: { name: "SO-T1", partnerId: new mongoose.Types.ObjectId(customerId), dateOrder: new Date("2026-12-01T06:30:00Z") }, status: DOCUMENT_STATUS.APPROVED, totals: { amountTotal: 20000 }, orderLines: [] });
    const journals = await JournalEntry.countDocuments({ tenantId: T });

    const late = await simulateScenario(T, parseScenario({ kind: "late_payment", days: 30, partyId: customerId }), { today: TODAY });
    expect(late.balanceSource).not.toBe("journal_entries_fallback"); // D13 cut-over: ledger store
    expect(late).toMatchObject({ asOf: TODAY, openingCashMinor: 50_000_000, skipped: [] });
    expect(late.weeks[0]).toMatchObject({ weekStart: "2026-12-14", baselineMinor: 50_000_000, deltaMinor: 0 });
    expect(late.weeks[1].baselineMinor).toBe(50_000_000 + 11_800_000); // 24 Dec receipt
    expect(late.weeks[2].baselineMinor).toBe(50_000_000 + 11_800_000 + 2_000_000 - 4_000_000); // SO in, PO out on 31 Dec
    expect(late.lowestDeltaMinor).toBe(-13_800_000); // invoice and order both 30 days late
    expect(late.weeks[11].deltaMinor).toBe(0); // all landed inside 12 weeks

    const delay = await simulateScenario(T, parseScenario({ kind: "supplier_delay", days: 120, partyId: supplierId }), { today: TODAY });
    expect(delay.weeks[11].deltaMinor).toBe(4_000_000); // PO payment pushed past the horizon

    const rise = await simulateScenario(T, parseScenario({ kind: "price_rise", pct: 10 }), { today: TODAY });
    expect(rise.weeks[11].deltaMinor).toBe(200_000);

    const hire = await simulateScenario(T, parseScenario({ kind: "hiring_plan", startDate: "2026-12-15", headcount: 2, monthlyGrossMinor: 5_000_000 }), { today: TODAY });
    expect(hire.weeks[0].deltaMinor).toBe(-10_000_000);
    expect(hire.weeks[11].deltaMinor).toBe(-30_000_000); // 15 Dec, 15 Jan, 15 Feb
    expect(hire.skipped).toEqual([]);

    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journals); // previews never post
  });

  it("validates scenarios at the boundary and clamps month ends in hiring plans", () => {
    expect(() => parseScenario({ kind: "late_payment", days: 0 })).toThrow(/days/);
    expect(() => parseScenario({ kind: "supplier_delay", days: 5 })).toThrow(/partyId/);
    expect(() => parseScenario({ kind: "nope" })).toThrow(/kind/);
    const days = applyScenario([], { kind: "hiring_plan", startDate: "2027-01-31", headcount: 1, monthlyGrossMinor: 100 }, "2027-04-30").map((f) => f.day);
    expect(days).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
  });
});
