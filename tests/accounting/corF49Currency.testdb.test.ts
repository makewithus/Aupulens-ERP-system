/**
 * F49 (§61.14 COR-18 leftovers): sales users get the company's currencies, foreign receipts and advances post at the
 * rate that was entered, and the twin and the AI readers count foreign invoices in rupees, on what is still owed.
 * Real routes on the disposable replica set; auth, the AI event emitter and the model-based intent step are mocked.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let T = "";
let role = "sales";
let extracted: any = null;
let assistantContext = "";
const USER = new mongoose.Types.ObjectId().toString();
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: USER, tenantId: T, role, name: "FX" } })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
vi.mock("@/lib/ai/tenantAi", async (original) => ({
  ...(await original<any>()),
  resolveTenantAiSettings: vi.fn(async () => ({ tier: "PRO", aiSettings: {} })),
  callClaudeForTenant: vi.fn(async (...args: any[]) => { assistantContext = JSON.stringify(args); return { text: extracted ? JSON.stringify(extracted) : "ok" }; }),
}));
vi.mock("@/lib/ai/erpAssistant", async (original) => ({ ...(await original<any>()), tryErpAssistant: vi.fn(async () => null) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Customer from "@/models/sales/Customer";
import Payment from "@/models/sales/Payment";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { buildBusinessGraph, getOutstandingReceivables } from "@/lib/twin/graph";
import { sales } from "@/lib/ai/brain/modules/sales";
import { GET as currenciesRoute } from "@/app/api/sales/currencies/route";
import { POST as createPaymentRoute } from "@/app/api/sales/payments/route";
import { POST as memoryQuery } from "@/app/api/sales/ai-memory-query/route";
import { POST as salesAssistant } from "@/app/api/sales/ai-assistant/route";
import { useAccountingCurrencyStore } from "@/store/useAccountingCurrencyStore";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
let customer: mongoose.Types.ObjectId;
let bank = "";
const post = async (handler: any, body: object) => {
  const res = await handler(makeRequest("http://localhost/api/x", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, ...(await res.json()) };
};
const lookup = (args: object) => (sales.read as any).sales_lookup.run(args, { tenantId: T, role, userId: USER });

describe.skipIf(!run)("F49 foreign currency in Sales", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    T = `f49-${Date.now().toString(36)}`;
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["ind-as"]) });
    bank = String((await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>())._id);
    customer = (await Customer.create({ tenantId: T, header: { name: "Acme Inc", is_company: true }, createdBy: USER } as any))._id as any;
    const base = { tenantId: T, customerId: customer, invoiceDate: new Date("2026-12-10"), dueDate: new Date("2027-01-10"), taxableAmount: 0 };
    await SalesInvoice.collection.insertMany([
      { ...base, number: "USD-1", status: "partially_paid", totalAmount: 100, currencyId: "USD", exchangeRate: 80, payments: [{ amount: 40 }] },
      { ...base, number: "INR-1", status: "saved", totalAmount: 1000, currencyId: "INR", payments: [] },
      { ...base, number: "DRAFT-1", status: "draft", totalAmount: 5000, currencyId: "INR", payments: [] },
      { ...base, number: "CLOSED-1", status: "saved", totalAmount: 700, currencyId: "INR", payments: [], markedFullyPaid: true },
    ] as any[]);
  }, 60_000);

  it("gives the sales role the enabled currencies, and nothing else from the accounting settings", async () => {
    const before = await (await currenciesRoute(makeRequest("http://localhost/api/sales/currencies") as any, undefined as any)).json();
    expect(before.data.currency.enabledCurrencies.map((c: any) => c.code)).toEqual(["INR"]);
    expect(await AccountingSettings.countDocuments({ tenantId: T })).toBe(0);
    await AccountingSettings.create({ tenantId: T, createdBy: USER, currency: { baseCurrency: "INR", enabledCurrencies: [
      { code: "INR", symbol: "₹", name: "Indian Rupee", exchangeRate: 1 }, { code: "USD", symbol: "$", name: "US Dollar", exchangeRate: 84 },
    ] } } as any);

    // The store as the sales screens use it; the finance settings route is closed to this role (middleware).
    vi.stubGlobal("fetch", async (url: string) => url === "/api/sales/currencies"
      ? currenciesRoute(makeRequest(`http://localhost${url}`) as any, undefined as any)
      : Response.json({ error: "Forbidden" }, { status: 403 }));
    await useAccountingCurrencyStore.getState().fetchCurrency(true, "/api/sales/currencies");
    vi.unstubAllGlobals();
    expect(useAccountingCurrencyStore.getState().enabledCurrencies.map((c) => [c.code, c.exchangeRate])).toEqual([["INR", 1], ["USD", 84]]);

    const body = await (await currenciesRoute(makeRequest("http://localhost/api/sales/currencies") as any, undefined as any)).json();
    expect(Object.keys(body.data)).toEqual(["currency"]);
    role = "hr";
    expect((await currenciesRoute(makeRequest("http://localhost/api/sales/currencies") as any, undefined as any)).status).toBe(403);
    role = "sales";
  });

  it("the twin counts what is still owed, in rupees", async () => {
    const due = await getOutstandingReceivables(T);
    expect(Object.fromEntries(due.map((d) => [d.label, d.amount]))).toEqual({ "USD-1": 4800, "INR-1": 1000 });
    expect((await buildBusinessGraph(T)).stats.totalReceivable).toBe(5800);
  });

  it("the Brain lookup totals, ranks and lists foreign invoices in rupees", async () => {
    expect((await lookup({ entity: "invoice", operation: "sum", status: "issued" })).sum).toBe(8000 + 1000 + 700);
    expect((await lookup({ entity: "invoice", operation: "sum", status: "unpaid" })).sum).toBe(5800);
    const { rows } = await lookup({ entity: "invoice", operation: "list", status: "issued", sortBy: "largest" });
    expect(rows.map((r: any) => [r.number, r.total])).toEqual([["USD-1", 8000], ["INR-1", 1000], ["CLOSED-1", 700]]);
    expect(rows[0].originalAmount).toBe("USD 100");
    expect(rows[1].originalAmount).toBeUndefined();
    const legacy = await (sales.read as any).erp_query.run({ entity: "invoice", operation: "search", status: "issued" }, { tenantId: T, role, userId: USER });
    expect(legacy.rows.find((r: any) => r.number === "USD-1").amount).toBe(8000);
  });

  it("the AI memory query filters, totals and prints foreign invoices in rupees", async () => {
    extracted = { entity: "invoice", status: "unpaid", amountMin: 5000, amountMax: null, nameQuery: null, dateFrom: null, dateTo: null, wantsToOpen: false, asksForTotals: false };
    const big = await post(memoryQuery, { message: "show unpaid invoices above 5000" });
    expect(big.message).toContain("USD-1");
    expect(big.message).not.toContain("INR-1");
    expect(big.message).toContain("totaling ₹8,000");
    expect(big.message).toContain("₹8,000 (USD 100)");
  });

  it("the Sales assistant is given issued revenue in rupees", async () => {
    extracted = null;
    await post(salesAssistant, { message: "How is revenue this month?" });
    expect(assistantContext).toContain("9700");
  });

  it("records a foreign advance at the rate entered and refuses it without one", async () => {
    await AccountingSettings.updateOne({ tenantId: T }, { $set: { "currency.enabledCurrencies": [{ code: "INR", symbol: "₹", name: "Indian Rupee", exchangeRate: 1 }] } });
    const advance = { customerId: String(customer), amountReceived: 50, depositToAccountId: bank, paymentDate: "2026-12-15", status: "paid", allocations: [], currencyId: "USD" };
    expect((await post(createPaymentRoute, advance)).status).toBe(400);
    const ok = await post(createPaymentRoute, { ...advance, exchangeRate: 85 });
    expect(ok.status, ok.message).toBe(201);
    const stored = await Payment.findById(ok.data._id).lean<any>();
    expect([stored.currencyId, stored.exchangeRate, stored.unusedAmount]).toEqual(["USD", 85, 50]);
    expect((await lookup({ entity: "payment", operation: "sum" })).sum).toBe(4250);
    extracted = { entity: "payment", status: null, amountMin: null, amountMax: null, nameQuery: null, dateFrom: null, dateTo: null, wantsToOpen: false, asksForTotals: false };
    expect((await post(memoryQuery, { message: "show payments" })).message).toContain("₹4,250 (USD 50)");
  });
});
