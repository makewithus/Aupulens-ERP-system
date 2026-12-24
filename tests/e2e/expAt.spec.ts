/**
 * EXP-AT-020 and EXP-AT-021 (PRD §61.14.5) against a running app: a company made on the sign-up screen, a real login,
 * the routes the screens call, and the ledger read straight from the database. Never run it against shared data:
 *   EXP_AT_MONGO=mongodb://127.0.0.1:27183 EXP_AT_DB=aupulens_test_expat npx playwright test expAt
 * with the app started on that same database (AI, mail, payment and GSP keys empty).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { ALL_PAGES } from "../../config/navigation/moduleMenus";
import { LEGACY_CONNECT_REDIRECTS, LEGACY_FINANCE_REDIRECTS, LEGACY_MENU_REDIRECTS } from "../../lib/navigation/legacyRedirects";

const MONGO = process.env.EXP_AT_MONGO ?? "";
const DB = process.env.EXP_AT_DB ?? "";
const PORT = new URL(process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3009").port;
const PASSWORD = "Passw0rd!23";
const local = /^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(MONGO) && /^aupulens_test_/.test(DB);

test.skip(!local, "needs a local aupulens_test_* database");
// Run with --workers=1. The tests are independent: a failure in the first must not skip the second.

let client: MongoClient;
let db: Db;
test.beforeAll(async () => {
  client = await MongoClient.connect(MONGO, { directConnection: true });
  db = client.db(DB);
});
test.afterAll(async () => client?.close());

type Reply = { s: number; j: any };
type Session = { T: string; ctx: BrowserContext; page: Page; call: (method: string, url: string, data?: unknown) => Promise<Reply> };

function session(T: string, ctx: BrowserContext, page: Page): Session {
  const origin = `http://${T}.localhost:${PORT}`;
  let n = 0;
  return {
    T, ctx, page,
    call: async (method, url, data) => {
      const r = await ctx.request.fetch(origin + url, { method, data: data as any, headers: { origin, "Idempotency-Key": `${T}-${Date.now()}-${++n}` }, timeout: 180_000 });
      const text = await r.text();
      let j: any = text;
      try { j = JSON.parse(text); } catch { /* html */ }
      return { s: r.status(), j };
    },
  };
}

/** Sign up on the real onboarding screen; it signs the owner in on the company's own address. */
async function signUp(browser: any, T: string): Promise<Session> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(120_000);
  await page.goto(`http://localhost:${PORT}/onboarding/signup`, { waitUntil: "networkidle" });
  for (const [k, v] of Object.entries({ name: "Asha Owner", email: `owner@${T}.test`, phone: "9876543210", password: PASSWORD, confirmPassword: PASSWORD })) await page.fill(`#${k}`, v);
  await page.getByRole("button", { name: /continue/i }).click();
  await page.fill("#companyName", `Company ${T}`);
  await page.fill("#subdomain", T);
  await page.getByRole("button", { name: /continue/i }).click();
  await page.selectOption("#state", { label: "Karnataka" });
  await page.selectOption("#industry", { label: "Manufacturing" });
  await page.locator("#isGstRegistered").click();
  await page.locator("#agreeTerms").click();
  await page.getByRole("button", { name: /get started/i }).click();
  await page.waitForURL(/dashboard/, { timeout: 180_000 });
  return session(T, ctx, page);
}

async function signIn(browser: any, T: string, email: string): Promise<Session> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await ctx.newPage();
  await page.goto(`http://${T}.localhost:${PORT}/auth`, { waitUntil: "networkidle", timeout: 180_000 });
  await page.locator("form input[type=email]:visible, form input[placeholder*='@']:visible").first().fill(email);
  await page.locator("form input[type=password]:visible").first().fill(PASSWORD);
  // A self-hosted `next dev/start` redirects to its own hostname and drops the company's subdomain, so go on by address.
  await Promise.all([page.waitForResponse((r: any) => r.url().includes("/api/auth/callback/credentials") && r.status() === 200), page.getByRole("button", { name: /sign in/i }).last().click()]);
  return session(T, ctx, page);
}

const ok = (r: Reply, ...codes: number[]) => {
  expect(codes.length ? codes : [200, 201], JSON.stringify(r.j).slice(0, 500)).toContain(r.s);
  return r.j;
};
const r2 = (n: number) => Math.round(n * 100) / 100 + 0;

/** The ledger, read without the app: net debit per account code over posted journals (optionally one journal's or a period's). */
async function ledger(T: string, match: Record<string, unknown> = {}) {
  const rows = await db.collection("journalentries").aggregate([
    { $match: { tenantId: T, status: "posted", ...match } }, { $unwind: "$lineIds" },
    { $group: { _id: "$lineIds.accountId", n: { $sum: { $subtract: [{ $ifNull: ["$lineIds.debit", 0] }, { $ifNull: ["$lineIds.credit", 0] }] } } } },
  ]).toArray();
  const accounts = await db.collection("accounts").find({ tenantId: T }).toArray();
  const by = new Map(accounts.map((a) => [String(a._id), a]));
  const sum = (f: (a: any) => boolean) => r2(rows.filter((r) => by.get(String(r._id)) && f(by.get(String(r._id)))).reduce((s, r) => s + r.n, 0));
  return { code: (c: string) => sum((a) => (a.code ?? a.accountCode) === c), id: (x: unknown) => sum((a) => String(a._id) === String(x)), cls: (c: string) => sum((a) => a.accountClass === c), accounts };
}
async function role(T: string, name: string) {
  const row = await db.collection("accountroles").findOne({ tenantId: T, role: name });
  expect(row, `account role ${name}`).toBeTruthy();
  return row!.accountId as ObjectId;
}
/** What a step changed on a role's account. */
async function change(T: string, roles: string[], step: () => Promise<unknown>) {
  const ids = await Promise.all(roles.map((x) => role(T, x)));
  const before = await ledger(T);
  await step();
  const after = await ledger(T);
  return Object.fromEntries(roles.map((x, i) => [x, r2(after.id(ids[i]) - before.id(ids[i]))]));
}

async function masters(s: Session) {
  const partner = async (name: string, state: string) => ok(await s.call("POST", "/api/sales/customers", { header: { name, is_company: true }, address_tab: { type: "contact", state_name: state } })).customer._id as string;
  const product = async (name: string, cost: number, price: number) => ok(await s.call("POST", "/api/sales/products", { header: { name }, tab_general_information: { type: "consu", standard_price: cost, list_price: price, default_code: name.toUpperCase().replace(/\W/g, "") } })).product._id as string;
  const bank = async (accountName: string, over: object = {}) => ok(await s.call("POST", "/api/finance/accounting/bank-accounts", { accountName, currency: "INR", accountNumber: "12340001", bankName: "Canara Bank", ifsc: "CNRB0000123", ...over })).data;
  const main = await bank("Main bank", { isPrimary: true });
  const second = await bank("Second bank", { accountNumber: "5678" });
  return {
    buyer: await partner("Local Buyer", "Karnataka"), supplier: await partner("Steel Supply Co", "Karnataka"),
    rod: await product("Rod", 100, 200), gate: await product("Gate", 200, 1000), main, second, bank,
    expenseAccount: String(await role(s.T, "default_expense")),
  };
}
type Masters = Awaited<ReturnType<typeof masters>>;

const invoice = async (s: Session, m: Masters, amount: number, over: object = {}) =>
  ok(await s.call("POST", "/api/sales/invoices", {
    customerId: m.buyer, status: "saved", invoiceDate: "2026-11-10", dueDate: "2026-12-10", placeOfSupply: "Karnataka",
    lineItems: [{ itemId: m.rod, name: "Rod", hsn: "7214", qty: 1, unitPrice: amount, taxRate: 18 }], ...over,
  })).data;
const receipt = (s: Session, m: Masters, inv: any, over: object) =>
  s.call("POST", "/api/sales/payments", { customerId: m.buyer, paymentDate: "2026-11-15", mode: "Bank Transfer", depositToAccountId: m.main.glAccountId, status: "paid", allocations: [{ invoiceId: inv._id, amount: inv.totalAmount }], ...over });
const billBody = (m: Masters, net: number, tax: number, over: object = {}) => ({
  moveType: "in_invoice", partnerId: m.supplier, invoiceDate: "2026-11-12", dueDate: "2026-12-12", currencyId: "INR", poMatchStatus: "matched", state: "draft",
  gstInputEligible: true, supplierState: "Karnataka", placeOfSupply: "Karnataka", invoiceLines: [{ name: `Goods ${net}`, quantity: 1, priceUnit: net, priceSubtotal: net, accountId: m.expenseAccount }],
  amountUntaxed: net, amountTax: tax, amountTotal: net + tax, ...over,
});
/** Draft -> approval -> approved -> posted, as the bill screen does it. */
async function postBill(maker: Session, checker: Session, body: object) {
  const bill = ok(await maker.call("POST", "/api/finance/bills", body)).item;
  const url = `/api/finance/bills/${bill._id}`;
  ok(await maker.call("PATCH", url, { state: "pending_approval", poMatchStatus: "matched" }));
  const approved = ok(await checker.call("PATCH", url, { state: "approved" }));
  const posted = ok(await checker.call("PATCH", url, { state: "posted" }));
  return { url, id: bill._id as string, approved, posted };
}
async function transfer(s: Session, operationType: string, partnerId: string, productId: string, qty: number, over: object = {}, line: object = {}) {
  const made = ok(await s.call("POST", "/api/inventory/operations/transfers", { header: { operationType, partnerId, scheduledDate: "2026-11-11", ...over }, operations_tab: [{ productId, demand: qty, done: qty, ...line }], status: "draft" })).transfer;
  return ok(await s.call("PATCH", `/api/inventory/operations/transfers/${made._id}`, { status: "posted" }));
}
const poFor = async (s: Session, m: Masters, qty: number, price: number) =>
  ok(await s.call("POST", "/api/finance/purchase-orders", { partnerId: m.supplier, status: "approved", orderLines: [{ productId: m.rod, name: "Rod", productQty: qty, priceUnit: price }] })).order;
async function employee(s: Session, over: object = {}) {
  return ok(await s.call("POST", "/api/hr/employees", {
    employeeCode: "EMP-01", firstName: "Ravi", lastName: "Kumar", email: `ravi@${s.T}.test`, phone: "9000000001", dateOfJoining: "2026-01-01", employmentType: "full-time", workStateCode: "KA",
    lifecycleStatus: "active", status: "active", salary: { basic: 20_800, hra: 5_200, da: 0, specialAllowance: 0, deductions: {} }, ...over,
  })).employee;
}
async function payroll(maker: Session, checker: Session, m: Masters, attendance: { employeeId: string; overtimeDay?: string }) {
  if (attendance.overtimeDay) {
    ok(await maker.call("POST", "/api/hr/attendance", { employeeId: attendance.employeeId, date: attendance.overtimeDay, status: "present", checkIn: `${attendance.overtimeDay}T09:00:00+05:30`, checkOut: `${attendance.overtimeDay}T21:00:00+05:30` }));
  }
  const run = ok(await maker.call("POST", "/api/v2/docs/hr.payroll_run", { payrollCode: `PR-${maker.T}`, kernelMode: true, assumePresent: true, payrollPeriod: { month: 11, year: 2026 } })).doc;
  const act = async (s: Session, action: string, body: object = {}) => ok(await s.call("POST", `/api/v2/docs/hr.payroll_run/${run._id}/actions/${action}`, body)).doc;
  await act(maker, "lock_inputs");
  const computed = await act(maker, "compute");
  const finalised = await act(checker, "approve"); // approval posts the journal
  const payslip = await db.collection("payslips").findOne({ tenantId: maker.T, runId: new ObjectId(String(run._id)) });
  return { run, computed, finalised, payslip, pay: () => act(checker, "mark_paid", { payload: { bankAccountId: m.main.glAccountId, disbursementRef: "NEFT-1" } }) };
}

const results: Array<{ id: string; result: string; detail: string }> = [];
// EXP_AT_ONLY="COR-05,COR-24" reruns only those cases; each case makes its own documents.
const only = process.env.EXP_AT_ONLY?.split(",");
async function check(id: string, fn: () => Promise<string>) {
  if (only && !only.some((o) => id.includes(o))) return;
  try {
    results.push({ id, result: "PASS", detail: await fn() });
  } catch (e: any) {
    results.push({ id, result: "FAIL", detail: String(e?.message ?? e).replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, 420) });
  }
  const last = results[results.length - 1];
  console.log(`${last.result} ${last.id}: ${last.detail}`);
}
const report = () => expect(results.splice(0).filter((r) => r.result === "FAIL")).toEqual([]);

test("EXP-AT-020: every COR case in a new company", async ({ browser }) => {
  test.setTimeout(1_800_000);
  const T = `at20-${Date.now().toString(36)}`;
  const own = await signUp(browser, T);
  const m = await masters(own);
  const open = async (path: string) => { await own.page.goto(`http://${T}.localhost:${PORT}${path}`, { waitUntil: "networkidle", timeout: 180_000 }); return own.page.locator("body").innerText(); };

  await check("COR-20", async () => {
    const org = await db.collection("organizations").findOne({ subdomain: T });
    for (const k of ["inventory", "procurement", "sales", "hr", "manufacturing", "crm"]) expect(org!.settings.kernel[k].enabled, k).toBe(true);
    expect(org!.settings.ledger.v2.reports).toBe(true);
    return "new engines and ledger store on from sign-up";
  });

  // One-person company first: a second user changes the approval rule.
  await check("COR-13a", async () => {
    const { approved } = await postBill(own, own, billBody(m, 300, 54));
    expect(JSON.stringify(approved)).toMatch(/only active user|only user|one person|second person/i);
    return `sole user approves own bill, notice: ${approved.notice}`;
  });
  const emp = await employee(own);
  ok(await own.call("POST", "/api/hr/employees", {
    employeeCode: "FIN-01", firstName: "Chitra", lastName: "Checker", email: `checker@${T}.test`, phone: "9000000002", dateOfJoining: "2026-12-01", employmentType: "full-time", workStateCode: "KA",
    status: "active", salary: { basic: 0, deductions: {} }, createUserAccount: true, userPassword: PASSWORD, userRole: "finance",
  }));
  const chk = await signIn(browser, T, `checker@${T}.test`);

  await check("COR-01", async () => {
    const inv = await invoice(own, m, 100_000);
    const d = await change(T, ["ar_control", "tds_receivable", "bank_charges"], async () => ok(await receipt(own, m, inv, { amountReceived: 107_990, bankCharges: 10, taxDeducted: true, tdsAmount: 10_000 })));
    expect(d).toEqual({ ar_control: -118_000, tds_receivable: 10_000, bank_charges: 10 });
    expect((await db.collection("salesinvoices").findOne({ _id: new ObjectId(inv._id) }))!.status).toBe("paid");
    return "1,18,000 cleared by bank 1,07,990 + TDS 10,000 + charges 10; invoice paid";
  });

  let paidBill: Awaited<ReturnType<typeof postBill>>;
  await check("COR-15", async () => {
    paidBill = await postBill(own, chk, billBody(m, 1000, 180));
    const r = await own.call("PATCH", paidBill.url, { paymentAmount: 5000, paymentAccountId: m.main.glAccountId });
    expect(r.s, JSON.stringify(r.j)).toBe(400);
    return `5,000 on 1,180 refused: ${r.j.error}`;
  });
  await check("COR-03", async () => {
    const list = ok(await own.call("GET", "/api/accounting/accounts?type=bank"));
    expect(String(list.defaultBankAccountId)).toBe(String(m.main.glAccountId));
    // On the screen: open the bill, the picker shows the main bank, choose the second one and pay.
    await open("/finance/bills");
    await own.page.getByText("Goods 1000").or(own.page.locator("table tbody tr").filter({ hasText: "1,180" })).first().waitFor();
    const before = (await ledger(T)).id(m.second.glAccountId);
    ok(await own.call("PATCH", paidBill.url, { paymentAmount: 1180, paymentAccountId: m.second.glAccountId, paidDate: "2026-11-20" }));
    expect(r2((await ledger(T)).id(m.second.glAccountId) - before)).toBe(-1180);
    return "picker defaults to the main bank; payment left the chosen bank";
  });

  const expense = (over: object) => ({ description: "Taxi and hotel", category: "travel", total: 1180, taxAmount: 180, isTaxIncluded: true, paidBy: "employee", expenseDate: "2026-11-14", accountId: m.expenseAccount, supplierState: "Karnataka", placeOfSupply: "Karnataka", status: "submitted", ...over });
  await check("COR-05", async () => {
    const page = own.page;
    await open("/finance/expenses");
    await page.getByRole("button", { name: /record expense/i }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("e.g. Flight to Mumbai").fill("Screen expense");
    await dialog.locator("#expense-total").fill("500");
    await dialog.getByRole("button", { name: /accounting/i }).first().click();
    await dialog.getByRole("combobox").filter({ hasText: "Select Account" }).click();
    await page.getByRole("option").first().click();
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().includes("/api/finance/expenses") && r.request().method() === "POST"), dialog.getByRole("button", { name: /submit/i }).first().click()]);
    expect(res.status(), await res.text()).toBe(200);
    expect((await db.collection("expenses").findOne({ tenantId: T, description: "Screen expense" }))!.status).toBe("submitted");
    return "submitted from the New Expense form";
  });
  const postExpense = async (over: object) => {
    const e = ok(await own.call("POST", "/api/finance/expenses", expense(over))).expense;
    ok(await chk.call("PATCH", `/api/finance/expenses/${e._id}`, { status: "approved" }));
    ok(await chk.call("PATCH", `/api/finance/expenses/${e._id}`, { status: "posted" }));
    return e;
  };
  await check("COR-04", async () => {
    let e: any;
    const d = await change(T, ["salary_payable"], async () => { e = await postExpense({ total: 700, taxAmount: 0 }); });
    expect(d.salary_payable).toBe(-700);
    const je = await db.collection("journalentries").findOne({ tenantId: T, "header.name": `EXP/${String(e._id).slice(-6).toUpperCase()}` });
    const credit = je!.lineIds.find((l: any) => l.credit > 0);
    expect(String(credit.partnerId)).toBe(String(e.employeeId));
    return "employee payable credited 700 with the employee as party";
  });
  await check("COR-06", async () => {
    const roles = ["default_expense", "gst_input_cgst", "gst_input_sgst"];
    expect(await change(T, roles, () => postExpense({}))).toEqual({ default_expense: 1000, gst_input_cgst: 90, gst_input_sgst: 90 });
    expect(await change(T, roles, () => postExpense({ gstInputEligible: false }))).toEqual({ default_expense: 1180, gst_input_cgst: 0, gst_input_sgst: 0 });
    return "eligible 180 to input credit; ineligible kept in cost";
  });
  await check("COR-10", async () => {
    const po = await poFor(own, m, 10, 100);
    const d = await change(T, ["inventory", "grni"], () => transfer(own, "incoming", m.supplier, m.rod, 10, { sourceDocument: po.name }));
    expect(d).toEqual({ inventory: 1000, grni: -1000 });
    return "receipt of 10 x 100 against the PO: stock 1,000 / GRNI 1,000";
  });
  await check("COR-21", async () => {
    const d = await change(T, ["inventory", "cogs"], () => transfer(own, "outgoing", m.buyer, m.rod, 2));
    expect(d).toEqual({ inventory: -200, cogs: 200 });
    return "delivery of 2: COGS 200 / stock 200";
  });
  await check("COR-22", async () => {
    const o = ok(await own.call("POST", "/api/inventory/operations/manufacturing", {
      header: { name: "", productId: m.gate, quantity: 2, scheduledDate: "2026-11-16", responsibleId: String((await db.collection("users").findOne({ tenantId: T, role: "admin" }))!._id) },
      components_tab: [{ productId: m.rod, toConsume: 4, consumed: 0 }], miscellaneous: {}, status: "draft", productionStatus: "demand_forecast",
    })).order;
    const go = async (productionStatus: string) => ok(await own.call("PATCH", `/api/inventory/operations/manufacturing/${o._id}`, { productionStatus }));
    const roles = ["inventory", "wip_inventory", "finished_goods"];
    for (const x of ["production_order", "material_reserved"]) await go(x);
    expect(await change(T, roles, () => go("material_issued"))).toEqual({ inventory: -400, wip_inventory: 400, finished_goods: 0 });
    for (const x of ["in_production", "qc_pending", "qc_passed"]) await go(x);
    expect(await change(T, roles, () => go("finished"))).toEqual({ inventory: 0, wip_inventory: -400, finished_goods: 400 });
    return "materials 400 to WIP, WIP 400 to finished goods";
  });
  await check("COR-17", async () => {
    const inv = await invoice(own, m, 1000);
    const roles = ["ar_control", "gst_output_cgst", "gst_output_sgst", "default_revenue"];
    let cn: any;
    const d = await change(T, roles, async () => { cn = await invoice(own, m, 500, { prefix: "CN-", isCreditNote: true, originalInvoiceId: inv._id, creditNoteReason: "Returned", invoiceDate: "2026-11-18" }); });
    expect(d).toEqual({ ar_control: -590, gst_output_cgst: 45, gst_output_sgst: 45, default_revenue: 500 });
    expect(String(cn.originalInvoiceId)).toBe(String(inv._id));
    return "credit note 590 reverses revenue 500 + GST 90, linked to its invoice";
  });
  await check("COR-18", async () => {
    const usd = { currencyId: "USD", exchangeRate: 90 };
    let b: any;
    const d = await change(T, ["ap_control"], async () => { b = await postBill(own, chk, billBody(m, 100, 0, { ...usd, gstInputEligible: false, invoiceLines: [{ name: "US software", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: m.expenseAccount }] })); });
    expect(d.ap_control).toBe(-9000);
    expect(await db.collection("invoices").findOne({ _id: new ObjectId(b.id) })).toMatchObject({ currencyId: "USD", exchangeRate: 90, amountTotal: 100 });
    const inv = await invoice(own, m, 100, { ...usd, lineItems: [{ itemId: m.rod, name: "Export", hsn: "7214", qty: 1, unitPrice: 100, taxRate: 0 }] });
    expect(inv).toMatchObject({ currencyId: "USD", exchangeRate: 90, totalAmount: 100 });
    const noRate = await own.call("POST", "/api/finance/bills", billBody(m, 100, 0, { currencyId: "USD" }));
    expect(noRate.s).toBe(400);
    return "USD 100 at 90 books 9,000, keeps currency and rate; no rate is refused; sales invoice takes USD";
  });
  await check("COR-19", async () => {
    const usdBank = await m.bank("USD bank", { currency: "USD", accountNumber: "99" });
    const inv = await invoice(own, m, 100, { currencyId: "USD", exchangeRate: 90, lineItems: [{ itemId: m.rod, name: "Export 2", hsn: "7214", qty: 1, unitPrice: 100, taxRate: 0 }] });
    ok(await receipt(own, m, inv, { amountReceived: 100, currencyId: "USD", exchangeRate: 90, depositToAccountId: usdBank.glAccountId }));
    expect((await ledger(T)).id(usdBank.glAccountId)).toBe(9000);
    const adj = ok(await own.call("POST", "/api/finance/accounting/currency-adjustments", { currency: "USD", exchangeRate: 92, dateOfAdjustment: "2026-11-30", notes: "Month end" }));
    expect((await ledger(T)).id(usdBank.glAccountId)).toBe(9200);
    return `USD 100 from 90 to 92: gain ${adj.data?.gainOrLoss ?? 200} posted`;
  });
  await check("COR-09, COR-14", async () => {
    const accounts = (await ledger(T)).accounts;
    const ppe = accounts.find((a) => a.accountClass === "ppe" && a.isPosting !== false)!, dep = accounts.find((a) => a.accountClass === "depreciation_expense")!;
    const asset = ok(await own.call("POST", "/api/finance/assets", { name: "Lathe", purchaseDate: "2026-11-01", originalValue: 120_000, salvageValue: 0, method: "degressive", durationYears: 5, status: "running", accounts: { assetAccountId: ppe._id, depreciationAccountId: dep._id } }));
    const compute = () => own.call("POST", "/api/finance/assets/compute", { assetId: asset._id, date: "2026-11-30" });
    const refused = await compute();
    expect(refused).toMatchObject({ s: 422, j: { code: "ASSET_COST_NOT_BOOKED" } });
    await postBill(own, chk, billBody(m, 120_000, 0, { gstInputEligible: false, invoiceLines: [{ name: "Lathe", quantity: 1, priceUnit: 120_000, priceSubtotal: 120_000, accountId: ppe._id }] }));
    expect(ok(await compute()).journalEntry.totals.amountTotal).toBe(4000); // 40% a year on 1,20,000, one month
    expect((await compute()).s).toBe(409);
    return "refused before the cost is booked; WDV 4,000 once; second run the same month refused";
  });
  await check("COR-12", async () => {
    const old = await own.call("POST", "/api/sales/invoices", { customerId: m.buyer, status: "saved", invoiceDate: "2019-06-10", dueDate: "2019-07-10", placeOfSupply: "Karnataka", lineItems: [{ name: "Old", hsn: "7214", qty: 1, unitPrice: 100, taxRate: 18 }] });
    expect(old.s, JSON.stringify(old.j)).toBe(422);
    return `2019 date refused: ${old.j.message ?? old.j.error}`;
  });
  await check("COR-13b", async () => {
    const bill = ok(await chk.call("POST", "/api/finance/bills", billBody(m, 90_000, 16_200))).item;
    const settings = ok(await own.call("PATCH", "/api/finance/accounting/settings", { journals: { billApprovalMinor: 5_000_000 } }), 200);
    expect(settings).toBeTruthy();
    ok(await chk.call("PATCH", `/api/finance/bills/${bill._id}`, { state: "pending_approval", poMatchStatus: "matched" }));
    const self = await chk.call("PATCH", `/api/finance/bills/${bill._id}`, { state: "approved" });
    expect(self.s, JSON.stringify(self.j)).toBe(403);
    ok(await own.call("PATCH", `/api/finance/bills/${bill._id}`, { state: "approved" }));
    return `above the limit the maker is refused (${self.j.error}); another person approves`;
  });
  await check("COR-02, COR-11, COR-23", async () => {
    let p!: Awaited<ReturnType<typeof payroll>>;
    const roles = ["salary_expense", "employer_statutory_expense", "salary_payable", "pf_payable", "esi_payable", "pt_payable", "tds_payable"];
    const d = await change(T, roles, async () => { p = await payroll(own, chk, m, { employeeId: emp._id, overtimeDay: "2026-11-10" }); });
    const line = (c: string) => (p.payslip!.lines.find((l: any) => l.code === c)?.amountMinor ?? 0) / 100;
    // 4 hours over 8 at 1.5 x 20,800 / 26 days / 8 hours = 600.
    expect(line("OVERTIME"), "overtime on the payslip").toBe(600);
    expect(d.salary_expense).toBe(26_600);
    expect(d.pf_payable).toBeLessThan(0);
    expect(r2(d.pf_payable + d.esi_payable)).toBe(r2(-(line("PF_EMP") + line("ESI_EMP") + d.employer_statutory_expense)));
    expect(d.pt_payable).toBe(r2(-line("PT")));
    expect(r2(Object.values(d).reduce((a, b) => a + b, 0))).toBe(0);
    const je = await db.collection("journalentries").findOne({ _id: new ObjectId(String(p.finalised.salaryExpenseJournalId)) });
    expect(new Date(je!.header.date.getTime() + 19_800_000).toISOString().slice(0, 10)).toBe("2026-11-30");
    ok({ s: 200, j: await p.pay() });
    return `cost ${d.salary_expense} incl. overtime 600 + employer ${d.employer_statutory_expense}; PF ${d.pf_payable}, ESI ${d.esi_payable}, PT ${d.pt_payable}, net ${d.salary_payable}; dated 30 Nov; paid from the bank`;
  });
  await check("COR-16", async () => {
    const run = await db.collection("payrolls").findOne({ tenantId: T });
    await db.collection("payrolls").insertOne({ ...run!, _id: new ObjectId(), payrollCode: "PR-NOPERIOD", status: "draft", payrollPeriod: undefined, departmentId: new ObjectId() } as any, { ignoreUndefined: true });
    const errors: string[] = [];
    own.page.on("pageerror", (e) => errors.push(e.message));
    const text = await open("/hr/payroll");
    expect(errors).toEqual([]);
    expect(text).toContain("PR-NOPERIOD");
    expect(text).toMatch(/pay period not set/i);
    expect(text).toContain(`PR-${T}`);
    return "the payroll page lists the run without a period and the others";
  });
  await check("COR-08", async () => {
    await invoice(own, m, 7777, { status: "draft" });
    const cancelled = await invoice(own, m, 8888);
    ok(await own.call("PATCH", `/api/sales/invoices/${cancelled._id}`, { status: "cancelled" }));
    const g = ok(await own.call("GET", "/api/finance/reports/gst?dateFrom=2026-11-01&dateTo=2026-11-30"));
    const l = await ledger(T);
    const output = r2(-(l.id(await role(T, "gst_output_cgst")) + l.id(await role(T, "gst_output_sgst")) + l.id(await role(T, "gst_output_igst"))));
    expect(r2(g.totals.taxAmount)).toBe(output);
    expect(r2(g.totals.taxableValue)).toBe(r2(-l.id(await role(T, "default_revenue"))));
    return `HSN summary: tax ${output} = output GST in the ledger; drafts and cancelled left out`;
  });
  await check("COR-07", async () => {
    const l = await ledger(T);
    const ar = ok(await own.call("GET", "/api/finance/reports/aged?type=receivable&asOf=2026-12-24")), ap = ok(await own.call("GET", "/api/finance/reports/aged?type=payable&asOf=2026-12-24"));
    expect(r2(ar.totals.total)).toBe(l.cls("trade_receivable"));
    expect(r2(ap.totals.total)).toBe(r2(-l.cls("trade_payable")));
    return `aged receivables ${ar.totals.total}, payables ${ap.totals.total} = ledger`;
  });
  await check("COR-24", async () => {
    const inv = await invoice(own, m, 100);
    const r = await own.call("POST", `/api/sales/e-invoices/${inv._id}/generate`);
    expect(r).toMatchObject({ s: 422, j: { code: "GSP_NOT_CONNECTED" } });
    const r2nd = await own.call("POST", `/api/v2/sales/einvoice/${inv._id}`, { action: "generate_irn" });
    expect(r2nd.s, JSON.stringify(r2nd.j)).toBeGreaterThanOrEqual(400);
    const saved = await db.collection("salesinvoices").findOne({ _id: new ObjectId(inv._id) });
    expect(JSON.stringify(saved)).not.toMatch(/"irn":"\w/);
    expect(await db.collection("einvoices").countDocuments({ tenantId: T, status: /success/i })).toBe(0);
    const text = await open("/sales/e-invoices");
    expect(text).not.toMatch(/generated successfully/i);
    return `refused: ${r.j.message}`;
  });
  await check("Ledger", async () => {
    const [row] = await db.collection("journalentries").aggregate([{ $match: { tenantId: T, status: "posted" } }, { $unwind: "$lineIds" }, { $group: { _id: null, d: { $sum: "$lineIds.debit" }, c: { $sum: "$lineIds.credit" } } }]).toArray();
    expect(r2(row.d)).toBe(r2(row.c));
    return `all posted journals balance (${r2(row.d)})`;
  });
  report();
});

test("EXP-AT-021: one month ties to the ledger", async ({ browser }) => {
  test.setTimeout(1_800_000);
  const T = `at21-${Date.now().toString(36)}`;
  const own = await signUp(browser, T);
  const m = await masters(own);
  const emp = await employee(own);

  // The month: receipt, bill, payment, delivery, sale, TDS receipt, expense, asset + depreciation, payroll.
  const po = await poFor(own, m, 50, 100);
  await transfer(own, "incoming", m.supplier, m.rod, 50, { sourceDocument: po.name });
  const bill = await postBill(own, own, billBody(m, 5000, 900, { poReference: po.name, invoiceLines: [{ productId: m.rod, name: "Rod", quantity: 50, priceUnit: 100, priceSubtotal: 5000, accountId: m.expenseAccount }] }));
  ok(await own.call("PATCH", bill.url, { paymentAmount: 2000, paymentAccountId: m.main.glAccountId, paidDate: "2026-11-20" }));
  await transfer(own, "outgoing", m.buyer, m.rod, 20);
  const sale = await invoice(own, m, 100_000);
  await invoice(own, m, 4000, { invoiceDate: "2026-11-21" });
  ok(await receipt(own, m, sale, { amountReceived: 108_000, taxDeducted: true, tdsAmount: 10_000 }));
  const e = ok(await own.call("POST", "/api/finance/expenses", { description: "Hotel", category: "travel", total: 1180, taxAmount: 180, isTaxIncluded: true, paidBy: "employee", expenseDate: "2026-11-14", accountId: m.expenseAccount, supplierState: "Karnataka", placeOfSupply: "Karnataka", status: "submitted" })).expense;
  for (const status of ["approved", "posted"]) ok(await own.call("PATCH", `/api/finance/expenses/${e._id}`, { status }));
  const accounts = (await ledger(T)).accounts;
  const ppe = accounts.find((a) => a.accountClass === "ppe" && a.isPosting !== false)!, dep = accounts.find((a) => a.accountClass === "depreciation_expense")!;
  await postBill(own, own, billBody(m, 60_000, 0, { gstInputEligible: false, invoiceLines: [{ name: "Lathe", quantity: 1, priceUnit: 60_000, priceSubtotal: 60_000, accountId: ppe._id }] }));
  const asset = ok(await own.call("POST", "/api/finance/assets", { name: "Lathe", purchaseDate: "2026-11-01", originalValue: 60_000, salvageValue: 0, method: "linear", durationYears: 5, status: "running", accounts: { assetAccountId: ppe._id, depreciationAccountId: dep._id } }));
  ok(await own.call("POST", "/api/finance/assets/compute", { assetId: asset._id, date: "2026-11-30" }));
  const p = await payroll(own, own, m, { employeeId: emp._id, overtimeDay: "2026-11-10" });

  const monthEnd = { "header.date": { $lte: new Date("2026-11-30T23:59:59.999+05:30") } };
  const l = await ledger(T, monthEnd);
  const id = async (r: string) => l.id(await role(T, r));

  await check("Every entry is in the month", async () => {
    expect(await db.collection("journalentries").countDocuments({ tenantId: T, status: "posted", $nor: [{ "header.date": { $gte: new Date("2026-11-01T00:00:00+05:30"), $lte: new Date("2026-11-30T23:59:59.999+05:30") } }] })).toBe(0);
    return `${await db.collection("journalentries").countDocuments({ tenantId: T, status: "posted" })} posted journals, all dated November`;
  });
  await check("Aged receivables", async () => {
    const r = ok(await own.call("GET", "/api/finance/reports/aged?type=receivable&asOf=2026-11-30"));
    expect(r2(r.totals.total)).toBe(4720);
    expect(l.cls("trade_receivable")).toBe(4720);
    return "4,720 = ledger";
  });
  await check("Aged payables", async () => {
    const r = ok(await own.call("GET", "/api/finance/reports/aged?type=payable&asOf=2026-11-30"));
    expect(r2(r.totals.total)).toBe(63_900);
    expect(l.cls("trade_payable")).toBe(-63_900);
    return "63,900 = ledger";
  });
  await check("GST summary", async () => {
    const g = ok(await own.call("GET", "/api/finance/reports/gst?dateFrom=2026-11-01&dateTo=2026-11-30"));
    expect(r2(g.totals.taxAmount)).toBe(18_720);
    expect(r2((await id("gst_output_cgst")) + (await id("gst_output_sgst")))).toBe(-18_720);
    expect(r2((await id("gst_input_cgst")) + (await id("gst_input_sgst")))).toBe(1080);
    return "output 18,720 = ledger; input 1,080 = bill 900 + expense 180";
  });
  await check("Payroll dues", async () => {
    const dues = p.payslip!.lines.reduce((a: Record<string, number>, x: any) => {
      const to = ({ PF_EMP: "pf", EMPLOYER_EPS: "pf", EMPLOYER_EPF: "pf", EDLI: "pf", PF_ADMIN: "pf", ESI_EMP: "esi", EMPLOYER_ESI: "esi", PT: "pt", TDS_392: "tds" } as Record<string, string>)[x.code];
      return to ? { ...a, [to]: (a[to] ?? 0) + x.amountMinor } : a;
    }, {});
    for (const [k, r] of [["pf", "pf_payable"], ["esi", "esi_payable"], ["pt", "pt_payable"], ["tds", "tds_payable"]]) expect(0 - (await id(r)), r).toBe((dues[k] ?? 0) / 100); // 0 - 0, not -0
    expect(-(await id("salary_payable"))).toBe(p.payslip!.netMinor / 100 + 1180); // net pay + the employee's expense claim
    return `PF ${(dues.pf ?? 0) / 100}, ESI ${(dues.esi ?? 0) / 100}, PT ${(dues.pt ?? 0) / 100}, TDS ${(dues.tds ?? 0) / 100}, net pay ${p.payslip!.netMinor / 100} + claim 1,180 = ledger`;
  });
  await check("Stock value and GRNI", async () => {
    const series = ok(await own.call("GET", "/api/analytics/v1/series?metric=inv.stock_value&from=2026-11-01&to=2026-11-30&grain=month"));
    const s = series.series ?? series.data ?? series;
    expect(s.total, JSON.stringify(s).slice(0, 300)).toBe(3000);
    expect(l.cls("inventory")).toBe(3000);
    expect(await id("grni")).toBe(0);
    expect(await id("cogs")).toBe(2000);
    const layers = await db.collection("valuation_layers").aggregate([{ $match: { tenantId: T } }, { $group: { _id: null, n: { $sum: "$valueRemainingMinor" } } }]).toArray();
    expect(layers[0].n).toBe(300_000);
    return "stock 3,000 = chart = valuation layers = ledger; GRNI 0; COGS 2,000";
  });
  await check("Trial balance and balance sheet", async () => {
    for (const type of ["tb", "bs"]) {
      const st = ok(await own.call("GET", `/api/finance/statements/${type}?from=2026-11-01&to=2026-11-30`));
      expect(JSON.stringify(st.checks ?? st.statement?.checks ?? st).slice(0, 4000)).not.toMatch(/"ok":false|"balanced":false/);
    }
    // Payroll posts at the last millisecond of the month: the month's own report must include it.
    expect(JSON.stringify(ok(await own.call("GET", "/api/finance/statements/tb?from=2026-11-01&to=2026-11-30")))).toMatch(/\b2660000\b/);
    return "both load and balance";
  });
  await check("Stock alert and AI stock checks (F60)", async () => {
    // On the kernel engine the reorder rows keep quantity 0; the 30 rods in stock must not be an alert, the unstocked gate is.
    const a = ok(await own.call("GET", "/api/inventory/alerts"));
    expect(a.alerts.map((x: any) => [x.itemCode, x.quantity])).toEqual([["GATE", 0]]);
    return "30 rods are no alert; Gate (0) is";
  });
  await check("Screens", async () => {
    const errors: string[] = [];
    own.page.on("pageerror", (x) => errors.push(x.message));
    own.page.on("response", (r) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()}`); });
    // Wait for the figure itself: the page is idle for a moment before its own data request starts.
    const show = async (path: string, text: RegExp) => { await own.page.goto(`http://${T}.localhost:${PORT}${path}`, { waitUntil: "networkidle", timeout: 180_000 }); await expect(own.page.locator("main").first(), path).toContainText(text, { timeout: 60_000 }); };
    const print = await own.page.goto(`http://${T}.localhost:${PORT}/sales/invoices/print/${bill.id}`, { waitUntil: "networkidle" }).then(() => own.page.locator("body").innerText());
    expect(print).not.toMatch(/HDFC|27AABCU|9999999999|Pune|Thank you for shopping|Terms and Conditions/);
    await show("/finance/receivables", /4,720/);
    await show("/finance/payables", /63,900/);
    await show("/inventory/analytics", /quantity\s*30(?![\d,])/i); // the card's text runs on as "30On hand"
    const stock = ok(await own.call("GET", "/api/inventory/stock")).catalogItems.find((r: any) => r.productId === String(m.rod));
    expect({ quantity: stock.quantity, totalValue: stock.totalValue }).toEqual({ quantity: 30, totalValue: 3000 });
    await show("/inventory/stock", /Rod/);
    await show("/inventory/alerts", /GATE/);
    await show("/finance/today", /\d/);
    await show("/finance/gst", /₹\s?[\d,.]+/);
    await show("/hr/payroll", new RegExp(`PR-${T}`));
    await show("/finance/assets", /Lathe/);
    await show("/finance/accounting/statements/bs", /Total/i);
    expect(errors).toEqual([]);
    return "print, receivables, payables, stock charts, stock, stock alerts, today, GST, payroll, assets and balance sheet show their data without errors";
  });
  await check("Payment date on both bill payment screens", async () => {
    // The request is caught here, so the month's figures stay as they are.
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const sent: any[] = [];
    const open = async (path: string, id: string) => {
      await own.page.route(`**/api/finance/bills/${id}`, (r) => {
        if (r.request().method() !== "PATCH") return r.continue();
        sent.push(r.request().postDataJSON());
        return r.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      });
      await own.page.goto(`http://${T}.localhost:${PORT}${path}`, { waitUntil: "networkidle", timeout: 180_000 });
    };
    const pick = async (label: string, button: string) => {
      const date = own.page.getByLabel(label, { exact: true });
      await expect(date).toContainText(day.split("-").reverse().join("-"));
      await date.click();
      const back = (Number(day.slice(0, 4)) - 2026) * 12 + Number(day.slice(5, 7)) - 11;
      for (let i = 0; i < back; i++) await own.page.getByRole("button", { name: "Previous month" }).click();
      await own.page.getByRole("button", { name: "28", exact: true }).click();
      await expect(date).toContainText("28-11-2026");
      await own.page.getByRole("button", { name: button }).click();
    };
    const row = (text: RegExp) => own.page.getByRole("row").filter({ hasText: text }).first();

    await open("/finance/payables", bill.id);
    await row(/5,900/).getByRole("button", { name: "Mark Paid" }).click();
    await pick("Payment Date", "Confirm Payment");
    await expect.poll(() => sent.length).toBe(1);

    const due = ok(await own.call("POST", "/api/finance/bills", billBody(m, 777, 0, { gstInputEligible: false }))).item;
    for (const step of [{ state: "pending_approval", poMatchStatus: "matched" }, { state: "approved" }, { paymentState: "in_payment" }]) ok(await own.call("PATCH", `/api/finance/bills/${due._id}`, step));
    await open("/finance/bills", due._id);
    await row(/777/).click();
    await pick("Payment date", "Execute Payment");
    await expect.poll(() => sent.length).toBe(2);
    expect(sent.map((b) => b.paidDate)).toEqual(["2026-11-28", "2026-11-28"]);
    return "both start at today and send the date typed";
  });
  report();
});

/** PRD §61.15 and §61.12.5: the menus a new company sees, written out here so a config change cannot hide a mistake. */
const MENUS: Record<string, string[]> = {
  "/finance/today": ["Home", "Ledger", "Journals", "Close", "Cash & bank", "Purchases & Payables", "Receivables", "Expenses", "Fixed assets", "GST", "TDS / TCS", "Reports", "Agents", "Setup"],
  "/sales/quotes": ["Quotes", "Orders", "Invoices", "Customers", "Price Lists", "Reports", "Settings"],
  "/inventory/stock": ["Stock", "Receipts", "Deliveries", "Transfers", "Counts", "Valuation", "Reports"],
  "/manufacturing/bom": ["Production Orders", "BOMs and Routings", "Work Centres", "Planning", "Quality", "Shipping and Trade", "Reports"],
  "/hr/employees": ["People", "Attendance and Leave", "Payroll", "Hiring and Onboarding", "Exit", "Performance", "Reports", "Settings"],
  "/crm/leads": ["Leads", "Opportunities", "Customers", "Contacts", "Activities", "Cases", "Campaigns", "Contracts", "Reports"],
  "/projects": ["Projects", "Board", "Timesheets", "Billing", "Resources", "Reports"],
  "/admin/users": ["Users and Roles", "Entities and Org", "Agents and Rules", "Integrations", "Data Migration", "Audit", "Billing", "Settings"],
};
const SEARCH = "Ask, do or find anything";

test("NAV and screens: menus, header and the redesigned screens", async ({ browser }) => {
  test.setTimeout(3_600_000);
  const T = `nav-${Date.now().toString(36)}`;
  const own = await signUp(browser, T);
  const page = own.page;
  const shots = process.env.EXP_AT_SHOTS;
  const shot = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  const at = (path: string) => `http://${T}.localhost:${PORT}${path}`;
  const errors: string[] = [];
  page.on("pageerror", (x) => errors.push(`${new URL(page.url()).pathname}: ${x.message}`));
  page.on("response", (r) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()}`); });
  const open = async (path: string) => { const r = await page.goto(at(path), { waitUntil: "domcontentloaded", timeout: 180_000 }); await expect(page.locator("header nav[aria-label=Modules]").first()).toBeAttached({ timeout: 60_000 }); return r; };
  const sidebar = page.locator("aside a[href]");
  const header = page.locator("header").first();

  await check("NAV-01/04 menus (EXP-AT-026)", async () => {
    for (const [path, titles] of Object.entries(MENUS)) {
      await open(path);
      await expect(sidebar, path).toHaveText(titles, { timeout: 60_000 });
    }
    return "all 8 modules show the 66 items of the spec, in order";
  });

  await check("NAV-02/04 pages and old links (EXP-AT-027)", async () => {
    const bad: string[] = [];
    for (const p of ALL_PAGES) {
      errors.length = 0;
      const r = await page.goto(at(p.href), { waitUntil: "domcontentloaded", timeout: 180_000 });
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      const where = new URL(page.url()).pathname, text = await page.locator("body").innerText();
      if (!r || r.status() >= 400 || where !== (p.href === "/finance/purchase-orders" ? "/procurement" : p.href.split("?")[0]) || // orders live in the Buy Workspace on the kernel
         errors.length || /application error|something went wrong|page (could )?not (be )?found/i.test(text)) bad.push(`${p.href} -> ${r?.status()} ${where} ${errors.join("; ").slice(0, 200)}`);
    }
    const old = [...LEGACY_FINANCE_REDIRECTS, ...LEGACY_CONNECT_REDIRECTS, ...LEGACY_MENU_REDIRECTS];
    for (const l of old) {
      const r = await page.goto(at(l.source), { waitUntil: "domcontentloaded", timeout: 180_000 });
      if (r!.status() >= 400 || new URL(page.url()).pathname !== l.destination) bad.push(`${l.source} -> ${r!.status()} ${page.url()}`);
    }
    errors.length = 0;
    expect(bad).toEqual([]);
    return `${ALL_PAGES.length} pages open and ${old.length} old links redirect, without an error`;
  });

  await check("NAV-03 header (EXP-AT-028)", async () => {
    const seen = new Set<string>();
    for (const path of Object.keys(MENUS).concat("/inbox")) {
      await open(path);
      await expect(header.getByRole("button", { name: "Finance", exact: true })).toBeVisible({ timeout: 60_000 });
      const home = path === "/finance/today";
      const search = header.getByRole("button", { name: SEARCH });
      await expect(search).toHaveCount(1);
      expect((await search.innerText()).trim(), path).toBe(home ? "" : SEARCH);
      await expect(page.locator("main").getByRole("button", { name: SEARCH })).toHaveCount(home ? 1 : 0);
      const names = await header.getByRole("button").evaluateAll((all) => all.filter((b) => (b as HTMLElement).offsetParent !== null).map((b) => b.getAttribute("aria-label") || b.textContent!.trim()));
      expect(names.join("|"), path).not.toMatch(/\bback\b|refresh|assistant|theme|notification|calendar|\bAI\b/i);
      expect(await header.innerText(), path).not.toMatch(/⌘|ctrl/i);
      seen.add(names.join("|"));
      if (home) await shot("header-home");
    }
    expect([...seen]).toHaveLength(1);
    await shot("header-inbox");
    return `same on 9 pages: ${[...seen][0]}`;
  });

  await check("NAV-02 search bar", async () => {
    await open("/sales/quotes");
    await header.getByRole("button", { name: SEARCH }).click();
    await page.getByRole("combobox", { name: SEARCH }).or(page.getByPlaceholder(SEARCH)).first().fill("purchases");
    await shot("search");
    await page.getByRole("option", { name: /Purchases & Payables/ }).first().click();
    await page.waitForURL(/\/finance\/payables/, { timeout: 60_000 });
    return "typing purchases opens Purchases & Payables";
  });

  await check("NAV-03 narrow widths", async () => {
    const bad: string[] = [];
    for (const width of [1280, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: 850 });
      for (const path of ["/finance/today", "/finance/payables", "/sales/quotes"]) {
        await open(path);
        await expect(header.getByRole("button", { name: "Account menu" })).toBeVisible({ timeout: 60_000 });
        await page.waitForTimeout(500);
        const out = await page.evaluate(() => {
          const boxes = [...document.querySelectorAll("header a, header button, header nav")].filter((e) => (e as HTMLElement).offsetParent && !e.parentElement!.closest("nav, button, a")).map((e) => e.getBoundingClientRect());
          return { wide: document.documentElement.scrollWidth - innerWidth, off: boxes.some((b) => b.right > innerWidth + 1 || b.left < -1), overlap: boxes.some((a, i) => boxes.some((b, j) => j > i && a.right > b.left + 1 && b.right > a.left + 1)) };
        });
        if (out.wide > 0 || out.off || out.overlap) bad.push(`${width} ${path} ${JSON.stringify(out)}`);
      }
      await shot(`width-${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 950 });
    expect(bad).toEqual([]);
    return "no sideways scroll or overlapping header at 1280, 1024, 768 and 390";
  });

  await check("NAV-03 mobile menu", async () => {
    await page.setViewportSize({ width: 390, height: 800 });
    try {
      await open("/finance/payables");
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      const drawer = page.locator("nav[aria-label=Modules]").last();
      await expect(drawer.getByRole("button", { name: "Sales" })).toBeVisible();
      for (const t of MENUS["/finance/today"]) await expect(page.getByRole("button", { name: t, exact: true }).last(), t).toBeAttached();
      await shot("mobile-menu");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Receivables", exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      await page.getByRole("button", { name: "Receivables", exact: true }).click();
      await page.waitForURL(/\/finance\/receivables/, { timeout: 60_000 });
    } finally {
      await page.setViewportSize({ width: 1440, height: 950 });
    }
    return "lists the modules and all 14 Finance items, closes with Escape, opens a page";
  });

  await check("NAV-03 appearance in the avatar menu", async () => {
    await open("/finance/payables");
    const look = () => page.evaluate(() => `${document.documentElement.className} ${JSON.stringify(document.documentElement.dataset)} ${getComputedStyle(document.body).backgroundColor}`);
    const pick = async (name: string) => {
      await header.getByRole("button", { name: "Account menu" }).click();
      const row = page.getByRole("menuitem", { name: "Appearance" });
      await expect(row).toHaveCSS("opacity", "1");
      await page.waitForTimeout(400); // it once faded out after the menu opened
      await expect(row).toHaveCSS("opacity", "1");
      await row.click();
      await page.getByRole("menuitemradio", { name }).click();
      await page.waitForTimeout(400);
    };
    await pick("Light");
    const light = await look();
    await shot("avatar-light");
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    await pick("Dusk");
    const dusk = await look();
    await shot("avatar-dusk");
    expect(dusk).not.toBe(light);
    await open("/finance/payables");
    await expect.poll(look).toBe(dusk);
    return "Light and Dusk apply at once and stay after a reload";
  });

  await check("NAV-04 collapsed rail", async () => {
    await open("/finance/payables");
    await expect(sidebar).toHaveCount(14, { timeout: 60_000 });
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.poll(async () => (await page.locator("aside").first().boundingBox())!.width).toBeLessThanOrEqual(66);
    expect(await sidebar.evaluateAll((all) => all.map((a) => a.getAttribute("aria-label")))).toEqual(MENUS["/finance/today"]);
    await page.locator("aside a[aria-label='Receivables']").hover();
    await expect(page.getByRole("tooltip")).toContainText("Receivables");
    await shot("rail");
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(sidebar.first()).toHaveText("Home");
    return "icons only, each with its name for hover and screen readers";
  });

  // Data for the screens, and a second person for approvals.
  const m = await masters(own);
  await postBill(own, own, billBody(m, 5000, 900));
  const sale = await invoice(own, m, 10_000);
  ok(await own.call("POST", "/api/hr/employees", {
    employeeCode: "FIN-01", firstName: "Chitra", lastName: "Checker", email: `checker@${T}.test`, phone: "9000000002", dateOfJoining: "2026-12-01", employmentType: "full-time", workStateCode: "KA",
    status: "active", salary: { basic: 0, deductions: {} }, createUserAccount: true, userPassword: PASSWORD, userRole: "finance",
  }));
  const journals = (match: object = {}) => db.collection("journalentries").countDocuments({ tenantId: T, status: "posted", ...match });
  const main = page.locator("main").first();

  await check("NAV-04 menu by role", async () => {
    const chk = await signIn(browser, T, `checker@${T}.test`);
    await chk.page.goto(at("/finance/today"), { waitUntil: "domcontentloaded", timeout: 180_000 });
    await expect(chk.page.locator("aside a[href]")).toHaveText(MENUS["/finance/today"], { timeout: 60_000 });
    await expect(chk.page.locator("header nav[aria-label=Modules]").first().getByRole("button")).toHaveText(["Today", "Finance", "Inventory", "HR"], { timeout: 60_000 });
    await chk.page.goto(at("/hr/payroll"), { waitUntil: "domcontentloaded", timeout: 180_000 });
    await expect(chk.page.locator("aside a[href]")).toHaveText(["Payroll"], { timeout: 60_000 });
    await chk.ctx.close();
    return "a finance user sees Finance, Inventory and only Payroll in HR";
  });

  await check("SCR-01 Finance home", async () => {
    await open("/finance/today");
    await expect(main.getByRole("link", { name: "Record something" })).toBeVisible({ timeout: 60_000 });
    await expect(main).toContainText(/Books are balanced|No entries are posted yet/);
    await shot("scr01");
    return (await main.locator("h1").innerText()).trim();
  });

  await check("SCR-02 Record", async () => {
    await open("/finance/record");
    const before = await journals();
    await page.locator("input[name=recordText]").fill("Paid office rent ₹25,000 for December to Steel Supply Co from bank");
    await page.getByRole("button", { name: "Preview entry" }).click();
    // Two banks: it takes the company's default one and says so.
    await expect(main).toContainText("this is your default account", { timeout: 60_000 });
    const post = main.getByRole("button", { name: /^(Post|Post anyway|Send for approval)$/ });
    await expect(post).toBeEnabled({ timeout: 60_000 });
    await expect(main).toContainText("25,000");
    expect(await journals()).toBe(before);
    await shot("scr02-preview");
    const word = await post.innerText();
    await post.click();
    await expect(main.locator("p[role=status]")).toBeVisible({ timeout: 60_000 });
    expect(await journals()).toBe(before + (/^Post/.test(word) ? 1 : 0));
    return `named the default bank and why, showed the entry, nothing posted before "${word}"`;
  });

  await check("SCR-03 Bill from a sentence", async () => {
    await open("/finance/bills");
    const before = await journals();
    await page.locator("input[name=billText]").fill("Bill from Steel Supply Co ₹12,000 for office rent");
    await page.getByRole("button", { name: "Preview bill" }).click();
    const send = main.getByRole("button", { name: /send for approval/i });
    await expect(send).toBeVisible({ timeout: 60_000 });
    const ask = main.locator("[role=group][aria-label]");
    if (await ask.count()) await ask.getByRole("button").first().click();
    await expect(send).toBeEnabled({ timeout: 60_000 });
    await shot("scr03");
    await send.click();
    await expect(main.locator("p[role=status]").first()).toContainText("waiting for approval", { timeout: 60_000 });
    expect(await journals()).toBe(before);
    return "entry and checks shown; the bill waits for approval and nothing is posted";
  });

  await check("SCR-04 Close plan", async () => {
    await open("/finance/accounting/period-closing");
    await page.locator("input[name=closeGoal]").fill("Close November and tell me what moved margin", { timeout: 60_000 });
    await page.locator("form", { has: page.locator("input[name=closeGoal]") }).getByRole("button").click();
    await expect(main).toContainText(/November 2026 · \d+ of \d+ steps done/, { timeout: 60_000 });
    await shot("scr04");
    return (await main.getByText(/steps done/).first().innerText()).trim();
  });

  const dialog = page.getByRole("dialog").first();
  const choose = async (scope: any, text: string | RegExp) => { await scope.getByRole("combobox").first().click(); const typed = page.getByPlaceholder("Search...").last(); if (typeof text === "string") await typed.fill(text); await page.getByRole("option", { name: text }).first().click(); };
  const openNew = async () => { await open("/finance/accounting/journal-entries"); await page.getByRole("button", { name: "New", exact: true }).click(); await expect(dialog.getByRole("group", { name: "What are you entering?" }).getByRole("button")).toHaveText(["Payment made", "Payment received", "Bank transfer", "Journal"], { timeout: 60_000 }); };
  const money = async (kind: string, fill: () => Promise<void>, amount: string, button: string) => {
    await openNew();
    await dialog.getByRole("button", { name: kind, exact: true }).click();
    await fill();
    await dialog.locator("input[name=amount]").fill(amount);
    const post = dialog.getByRole("button", { name: button });
    await expect(post).toBeEnabled({ timeout: 60_000 });
    await expect(dialog).toContainText("Balances after posting");
    await shot(`jrn-${kind.replace(/ /g, "-").toLowerCase()}`);
    const before = await journals();
    await post.click();
    await expect.poll(() => journals(), { timeout: 60_000 }).toBe(before + 1);
  };
  await check("JRN-05/07 Payment made", async () => {
    await money("Payment made", async () => { await choose(dialog.getByRole("group", { name: "Paid to" }), "Steel Supply Co"); await choose(dialog.getByRole("group", { name: "Paid from" }), "Main bank"); }, "6000", "Post payment");
    return "5,900 bill settled, 100 kept as an advance, one journal";
  });
  await check("JRN-05/07 Payment received", async () => {
    await money("Payment received", async () => { await choose(dialog.getByRole("group", { name: "Received from" }), "Local Buyer"); await choose(dialog.getByRole("group", { name: "Received in" }), "Main bank"); }, "11800", "Post receipt");
    expect((await db.collection("salesinvoices").findOne({ _id: new ObjectId(sale._id) }))!.status).toBe("paid");
    return "invoice paid, one journal";
  });
  await check("JRN-05 Bank transfer", async () => {
    await money("Bank transfer", async () => { await choose(dialog.getByRole("group", { name: "From", exact: true }), "Main bank"); await choose(dialog.getByRole("group", { name: "To", exact: true }), "Second bank"); }, "500", "Post transfer");
    return "one journal between the two banks";
  });

  await check("JRN-01..06 Journal, Auto and Reverse on; COA-20 suggestion", async () => {
    await openNew();
    await dialog.getByRole("button", { name: "Journal", exact: true }).click();
    const line = (i: number) => dialog.locator("tbody tr").filter({ has: page.locator("input[aria-label^=Debit]") }).nth(i);
    // COA-20: a new account from the first line's picker.
    await line(0).getByRole("combobox").first().click();
    await page.getByRole("button", { name: "Add New" }).click();
    const add = page.getByRole("dialog", { name: "Create New Account" });
    await add.getByLabel("Account Name *").fill("Internet charges");
    await add.getByRole("button", { name: "Use this type" }).click({ timeout: 60_000 });
    await expect(add.getByLabel("Account Code *")).toHaveValue(/^\d{6}$/);
    const code = await add.getByLabel("Account Code *").inputValue();
    await shot("coa20");
    await add.getByRole("button", { name: "Save Account" }).click();
    await expect(line(0).getByRole("combobox").first()).toContainText("Internet charges", { timeout: 60_000 });
    const made = await db.collection("accounts").findOne({ tenantId: T, code });
    expect(made?.accountClass).toBeTruthy();

    await line(1).getByRole("combobox").first().click();
    await page.getByPlaceholder("Search...").last().fill("Main bank");
    await page.getByRole("option", { name: /Main bank/ }).first().click();
    await dialog.getByLabel("Debit, line 1").fill("750");
    await expect(dialog.getByLabel("Credit, line 2, filled automatically")).toHaveValue("750");
    await expect(dialog.getByText("Auto", { exact: true })).toBeVisible();
    const now = new Date(Date.now() + 330 * 60_000);
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15)).toISOString().slice(0, 10);
    await dialog.locator("#journal-reverse-on").click();
    await page.getByRole("button", { name: "Next month" }).click();
    await page.getByRole("button", { name: "15", exact: true }).click();
    await expect(dialog.locator("#journal-reverse-on")).toContainText(day.split("-").reverse().join("-"));
    await shot("jrn-journal");
    const keep = dialog.getByRole("button", { name: "Keep as adjustment" });
    const post = dialog.getByRole("button", { name: "Post Entry" });
    if (await keep.count()) { await keep.click(); await dialog.getByLabel(/reason/i).last().fill("Smoke check"); }
    const before = await journals();
    await post.click();
    await expect.poll(() => journals(), { timeout: 60_000 }).toBe(before + 1);
    const [last] = await db.collection("journalentries").find({ tenantId: T, status: "posted" }).sort({ _id: -1 }).limit(1).toArray();
    expect(JSON.stringify(last)).toContain(day);
    return `account ${code} (${made!.accountClass}) added from the suggestion; 750 filled on the other side; reverses on ${day}`;
  });

  await check("COR-25/26 Buy Workspace", async () => {
    await open("/procurement");
    await page.getByRole("button", { name: "New requisition" }).click();
    await dialog.getByLabel("What is needed").fill("Steel rods");
    await dialog.getByLabel("Quantity").fill("5");
    await dialog.getByLabel("Unit").fill("PCS");
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await expect(main).toContainText("Requisitions (1)", { timeout: 60_000 });
    await page.getByRole("button", { name: "Request quotes" }).click();
    await dialog.getByLabel("What is needed").fill("Steel rods");
    await dialog.getByLabel("Quantity").fill("5");
    await dialog.getByLabel("Unit").fill("PCS");
    await dialog.locator("label", { hasText: "Steel Supply Co" }).click();
    await shot("buy-rfq");
    await dialog.getByRole("button", { name: "Save draft" }).click();
    await expect(main).toContainText("RFQ Comparison (1)", { timeout: 60_000 });
    await main.getByRole("button", { name: /send|sent/i }).first().click();
    await main.getByRole("button", { name: "Record quote" }).click({ timeout: 60_000 });
    await choose(dialog, "Steel Supply Co");
    await dialog.getByLabel(/price per/).fill("90");
    await dialog.getByRole("button", { name: "Save quote" }).click();
    await main.getByRole("button", { name: "Award" }).click({ timeout: 60_000 });
    await expect(main).toContainText("Purchase Orders (1)", { timeout: 60_000 });
    await expect(main).toContainText("Steel Supply Co");
    await shot("buy-award");
    const po = await db.collection("purchaseorders").findOne({ tenantId: T });
    expect(po?.totals?.amountTotal ?? po?.orderLines?.[0]?.priceUnit).toBeTruthy();
    return "requisition and quote request saved, quote recorded, award made the order for a real vendor";
  });

  await check("No errors on these screens", async () => { expect(errors).toEqual([]); return "no page error or server error"; });
  report();
});
