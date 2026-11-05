/**
 * Two workspaces on a real, disposable MongoDB: routes refuse references to the other workspace's records, and AI
 * workflows handed a record that already holds one (saved before the routes were guarded) never read through it.
 * Only auth is mocked. Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: async () => {} }));

import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import Expense from "@/models/finance/Expense";
import BankStatement from "@/models/finance/BankStatement";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import JournalEntry from "@/models/finance/JournalEntry";
import SaleOrder from "@/models/sales/SaleOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import CrmAccount from "@/models/crm/Account";
import CrmContact from "@/models/crm/Contact";
import CrmLead from "@/models/crm/Lead";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmCase from "@/models/crm/Case";
import CrmQuote from "@/models/crm/Quote";
import CrmCampaign from "@/models/crm/Campaign";
import CrmTask from "@/models/crm/Task";
import CrmContract from "@/models/crm/Contract";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import { PUT as putAutomation } from "@/app/api/crm/automations/[id]/route";
import { POST as createCase } from "@/app/api/crm/cases/route";
import { PUT as putCase } from "@/app/api/crm/cases/[id]/route";
import { POST as createTask } from "@/app/api/crm/tasks/route";
import { PUT as putTask } from "@/app/api/crm/tasks/[id]/route";
import { POST as createContract } from "@/app/api/crm/contracts/route";
import { PUT as putContract } from "@/app/api/crm/contracts/[id]/route";
import { POST as createJe } from "@/app/api/finance/journal-entries/route";
import { PATCH as patchJe } from "@/app/api/finance/journal-entries/[id]/route";
import { POST as createPo } from "@/app/api/finance/purchase-orders/route";
import { PATCH as patchPo } from "@/app/api/finance/purchase-orders/[id]/route";
import { POST as createInvoice } from "@/app/api/sales/invoices/route";
import { PATCH as patchInvoice } from "@/app/api/sales/invoices/[id]/route";
import { ai01DocumentIngestion } from "@/lib/aiRuntime/workflows/ai-01-document-ingestion";
import { ai02LedgerClassification } from "@/lib/aiRuntime/workflows/ai-02-ledger-classification";
import { computeBankPosition } from "@/lib/aiRuntime/workflows/ai-03-bank-reconciliation/position";
import { ai04ExpenseIntelligence } from "@/lib/aiRuntime/workflows/ai-04-expense-intelligence";
import { ai06PayablesOperations } from "@/lib/aiRuntime/workflows/ai-06-payables-operations";
import { ai07AccrualIntelligence } from "@/lib/aiRuntime/workflows/ai-07-accrual-intelligence";
import { ai09RevenueRecognition } from "@/lib/aiRuntime/workflows/ai-09-revenue-recognition";
import { ai10FixedAsset } from "@/lib/aiRuntime/workflows/ai-10-fixed-asset";
import { Q2C_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const oid = () => new mongoose.Types.ObjectId();
const ALPHA = "tenant-alpha";
const BRAVO = "tenant-bravo";
const REFUSED = "A linked record was not found.";
const req = (body: object) => ({ json: async () => body, url: "http://x/", headers: new Headers(), nextUrl: new URL("http://x/") }) as any;
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const ctx = { tenantId: ALPHA, policy: {} } as any;
const out = (v: unknown) => JSON.stringify(v);

async function seed(tenantId: string) {
  const f = Object.fromEntries(["user", "customer", "product", "account", "crmAccount", "contact", "lead", "opportunity", "crmCase", "quote", "campaign"].map((k) => [k, oid()])) as Record<string, mongoose.Types.ObjectId>;
  await raw(User, { _id: f.user, tenantId, name: "Staff", email: `staff@${tenantId}.test`, role: "admin", status: "active" });
  await raw(Customer, { _id: f.customer, tenantId, header: { name: `Customer of ${tenantId}` } });
  await raw(Product, { _id: f.product, tenantId, header: { name: `Product of ${tenantId}` } });
  await raw(Account, { _id: f.account, tenantId, name: "Rent", code: `6000-${tenantId}`, account_type: tenantId === ALPHA ? "expense" : "asset_fixed", internal_group: "expense", active: true });
  await raw(CrmAccount, { _id: f.crmAccount, tenantId, company_name: `Account of ${tenantId}` });
  await raw(CrmContact, { _id: f.contact, tenantId, first_name: "C", last_name: tenantId });
  await raw(CrmLead, { _id: f.lead, tenantId, lead_name: "L" });
  await raw(CrmOpportunity, { _id: f.opportunity, tenantId, deal_name: "D", stage: "Prospecting" });
  await raw(CrmCase, { _id: f.crmCase, tenantId, case_number: `C-${tenantId}` });
  await raw(CrmQuote, { _id: f.quote, tenantId, quote_number: `Q-${tenantId}` });
  await raw(CrmCampaign, { _id: f.campaign, tenantId, campaign_name: "M" });
  return f;
}

describe.skipIf(!run)("foreign references, two workspaces on a real database", () => {
  let a: Record<string, mongoose.Types.ObjectId>;
  let b: Record<string, mongoose.Types.ObjectId>;
  const ids: Record<string, mongoose.Types.ObjectId> = {};

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    a = await seed(ALPHA);
    b = await seed(BRAVO);
    for (const [key, model, doc] of [
      ["case", CrmCase, { case_number: "A1" }],
      ["task", CrmTask, { title: "T" }],
      ["contract", CrmContract, { contract_number: "A1" }],
      ["journal", JournalEntry, { status: "draft", header: { name: "J1" }, lineIds: [] }],
      ["po", PurchaseOrder, { name: "PO-A1", partnerId: a.customer, status: "draft", orderLines: [] }],
      ["invoice", SalesInvoice, { invoiceNumber: "INV-A1", status: "draft", lineItems: [] }],
    ] as [string, any, object][]) {
      ids[key] = oid();
      await raw(model, { _id: ids[key], tenantId: ALPHA, ...doc });
    }
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(() => h.auth.mockResolvedValue({ user: { id: String(a.user), role: "admin", tenantId: ALPHA, permissions: ["*"] } }));

  const cases: [string, (r: any) => Promise<Response>, (f: Record<string, any>) => object][] = [
    ["case create, account", (r) => (createCase as any)(r), (f) => ({ title: "x", account_id: f.crmAccount })],
    ["case create, contact", (r) => (createCase as any)(r), (f) => ({ title: "x", contact_id: f.contact })],
    ["case update, owner", (r) => putCase(r, params(ids.case)), (f) => ({ owner_id: f.user })],
    ["task create, assignee", createTask as any, (f) => ({ title: "x", assigned_to_id: f.user })],
    ["task create, lead", createTask as any, (f) => ({ title: "x", linked_lead_id: f.lead })],
    ["task update, case", (r) => putTask(r, params(ids.task)), (f) => ({ linked_case_id: f.crmCase })],
    ["task update, opportunity", (r) => putTask(r, params(ids.task)), (f) => ({ linked_opportunity_id: f.opportunity })],
    ["contract create, quote", (r) => (createContract as any)(r), (f) => ({ account_id: f.crmAccount, quote_id: f.quote })],
    ["contract update, campaign", (r) => putContract(r, params(ids.contract)), (f) => ({ campaign_id: f.campaign })],
    ["journal create, line account", createJe as any, (f) => ({ lineIds: [{ accountId: f.account, debit: 1 }] })],
    ["journal update, line partner", (r) => patchJe(r, params(ids.journal)), (f) => ({ lineIds: [{ partnerId: f.customer, debit: 1 }] })],
    ["PO create, line product", createPo as any, (f) => ({ partnerId: a.customer, name: `PO-${oid()}`, orderLines: [{ productId: f.product }] })],
    ["PO update, line product", (r) => patchPo(r, params(ids.po)), (f) => ({ orderLines: [{ productId: f.product }] })],
    ["sales invoice create, line item", createInvoice as any, (f) => ({ status: "draft", lineItems: [{ itemId: f.product, qty: 1, unitPrice: 1 }] })],
    ["sales invoice update, line item", (r) => patchInvoice(r, params(ids.invoice)), (f) => ({ lineItems: [{ itemId: f.product, qty: 1, unitPrice: 1 }] })],
  ];

  it.each(cases)("%s: refuses the other workspace's record, accepts its own", async (_name, call, body) => {
    const foreign = await call(req(body(b)));
    expect(foreign.status).toBe(400);
    expect((await foreign.json()).error).toBe(REFUSED);
    // Its own record may still fail other validation, thrown or returned; the reference check must not be why.
    const own = await call(req(body(a))).then((r) => r.json().catch(() => ({})), (e) => ({ error: e.message }));
    expect(own.error).not.toBe(REFUSED);
  });

  it("an update can't rewrite createdBy", async () => {
    const _id = oid(), author = oid();
    await raw(CrmAutomationRule, { _id, tenantId: ALPHA, name: "R", createdBy: author });
    await putAutomation(req({ name: "Renamed", createdBy: oid() }), params(_id));
    expect(await CrmAutomationRule.findById(_id).lean<any>()).toMatchObject({ name: "Renamed", createdBy: author });
  });

  describe("workflows reading a record that already holds a foreign reference", () => {
    const bill = async (partnerId: unknown, extra = {}) => {
      const _id = oid();
      await raw(Invoice, { _id, tenantId: ALPHA, name: `BILL-${_id}`, moveType: "in_invoice", state: "posted", paymentState: "not_paid", partnerId, amountTotal: 100, invoiceLines: [], ...extra });
      return String(_id);
    };
    const NAME = (t: string) => `Customer of ${t}`;

    it("AI-02", async () => {
      const read = async (p: unknown) => out(await ai02LedgerClassification.extract({ raw: { recordModel: "Invoice", recordId: await bill(p) } } as any, ctx));
      expect(await read(b.customer)).not.toContain(BRAVO);
      expect(await read(a.customer)).toContain(NAME(ALPHA));
    });

    it("AI-06 bill match and sweep", async () => {
      const read = async (p: unknown) => out(await ai06PayablesOperations.extract({ raw: { mode: "bill_match", invoiceId: await bill(p) } } as any, ctx));
      expect(await read(b.customer)).not.toContain(BRAVO);
      expect(await read(a.customer)).toContain(NAME(ALPHA));
      const sweep = out(await ai06PayablesOperations.extract({ raw: { mode: "sweep" } } as any, ctx));
      expect(sweep).not.toContain(BRAVO);
    });

    it("AI-07 GRNI scan", async () => {
      const line = { name: "Goods", receivedQty: 5, billedQty: 0, priceUnit: 10 };
      await raw(PurchaseOrder, { _id: oid(), tenantId: ALPHA, name: "PO-AI07-F", status: "approved", partnerId: b.customer, orderLines: [line] });
      await raw(PurchaseOrder, { _id: oid(), tenantId: ALPHA, name: "PO-AI07-O", status: "approved", partnerId: a.customer, orderLines: [line] });
      const scan = out(await ai07AccrualIntelligence.extract({ raw: { mode: "grni_scan" } } as any, ctx));
      expect(scan).not.toContain(BRAVO);
      expect(scan).toContain(NAME(ALPHA));
    });

    it("AI-09 revenue scan", async () => {
      const order = (partnerId: unknown, n: string) => ({ _id: oid(), tenantId: ALPHA, q2cStatus: Q2C_STATUS.SALES_ORDER, header: { name: n, partnerId }, totals: { amountTotal: 100 }, salesInvoiceIds: [] });
      await raw(SaleOrder, order(b.customer, "SO-F"));
      await raw(SaleOrder, order(a.customer, "SO-O"));
      const scan = out(await ai09RevenueRecognition.extract({ raw: { mode: "scan" } } as any, ctx));
      expect(scan).not.toContain(BRAVO);
      expect(scan).toContain(NAME(ALPHA));
    });

    it("AI-10 capital check", async () => {
      const lines = (accountId: unknown) => ({ invoiceLines: [{ name: "Thing", priceSubtotal: 5000, accountId }] });
      const read = async (acc: unknown) => out(await ai10FixedAsset.extract({ raw: { mode: "capital_check", invoiceId: await bill(a.customer, lines(acc)) } } as any, ctx));
      expect(await read(b.account)).not.toContain("asset_fixed");
      expect(await read(a.account)).toContain('"accountType":"expense"');
    });

    it("a foreign id in an event payload is not found", async () => {
      const docId = oid(), expenseId = oid(), statementId = oid(), invoiceId = oid();
      await raw(ExtractedDocument, { _id: docId, tenantId: BRAVO });
      await raw(Expense, { _id: expenseId, tenantId: BRAVO, description: "x", total: 1 });
      await raw(BankStatement, { _id: statementId, tenantId: BRAVO, header: { journalId: oid() } });
      await raw(Invoice, { _id: invoiceId, tenantId: BRAVO, name: "BILL-B", moveType: "in_invoice", invoiceLines: [] });
      await expect(ai01DocumentIngestion.extract({ raw: { extractedDocumentId: String(docId) } } as any, ctx)).rejects.toThrow(/not found/i);
      await expect(ai04ExpenseIntelligence.extract({ raw: { expenseId: String(expenseId) } } as any, ctx)).rejects.toThrow(/not found/i);
      expect(await computeBankPosition(ALPHA, String(statementId))).toBeNull();
      await expect(ai10FixedAsset.extract({ raw: { mode: "capital_check", invoiceId: String(invoiceId) } } as any, ctx)).rejects.toThrow(/not found/i);
    });
  });
});
