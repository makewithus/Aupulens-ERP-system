/**
 * CH-08 (PRD §63.6).
 * AC-CH-08a (disposable DB): sales.invoiced for a month equals the sum of posted sales-invoice revenue lines,
 *   on both D13 paths, and ties to the issued invoices' ex-GST amount; manual revenue journals and drafts are out.
 * Bookings = confirmed orders ex-GST by order date (IST); quote conversion = quotes issued that became an order/invoice.
 * AC-CH-08b (static): no Sales screen shows the word "Revenue".
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { chartSeriesResponseSchema, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-ch08-flagged";
const TU = "t-ch08-legacy";
const TENANTS = [TF, TU];
const USER = new mongoose.Types.ObjectId().toString();
const CUSTOMER = new mongoose.Types.ObjectId();
const ist = (day: string, hhmm = "12:00") => new Date(`${day}T${hhmm}:00+05:30`);

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), SaleOrder.deleteMany(q), SalesQuotation.deleteMany(q), SalesInvoice.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

let n = 0;
async function invoice(T: string, date: Date, taxable: number, tax: number, status = "saved") {
  const inv: any = await SalesInvoice.create({
    tenantId: T, number: `SI-${++n}`, customerId: CUSTOMER, invoiceDate: date, dueDate: date, status,
    lineItems: [{ name: "Item", qty: 1, unitPrice: taxable, lineTotal: taxable }], taxableAmount: taxable, totalAmount: taxable + tax,
  });
  if (status !== "draft") {
    await postSalesInvoiceJournal({ invoice: inv, tenantId: T, createdBy: USER, current: { taxableAmount: taxable, totalTax: tax, tcsAmount: 0, tdsAmount: 0, igst: tax } });
    await inv.save();
  }
}
const order = (T: string, name: string, date: Date, untaxed: number, extra: Record<string, unknown>) => ({
  tenantId: T, header: { name, partnerId: CUSTOMER, dateOrder: date }, orderLines: [], totals: { amountUntaxed: untaxed, amountTax: untaxed * 0.18, amountTotal: untaxed * 1.18 }, ...extra,
});
const quote = (T: string, i: number, date: Date, status: string, extra: Record<string, unknown> = {}) => ({
  tenantId: T, quoteNumber: `QT-${T}-${i}`, customerId: CUSTOMER, quoteDate: date, status, createdBy: USER, ...extra,
});

async function seed(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  const a = Object.fromEntries((await Account.find({ tenantId: T }).lean<any[]>()).map((x) => [x.code, String(x._id)]));
  await invoice(T, ist("2026-10-15"), 1000.5, 180.09);
  await invoice(T, ist("2026-11-03"), 2000, 360);
  await invoice(T, ist("2026-11-30", "23:59"), 99.99, 18); // last minute of November (IST)
  await invoice(T, ist("2026-12-01", "00:00"), 10, 1.8); // first minute of December (IST)
  await invoice(T, ist("2026-11-10"), 5000, 900, "draft"); // never posted
  // A manual revenue journal is P&L revenue but not a sales invoice: not counted.
  await createPostedJournalEntry({
    tenantId: T, origin: "manual", voucherType: "journal", createdBy: USER, header: { journalType: "general", date: ist("2026-11-20") },
    lineIds: [{ accountId: a["110210"], debit: 777, credit: 0 }, { accountId: a["410110"], debit: 0, credit: 777 }],
  } as any, null, { emitEvent: false });

  await SaleOrder.insertMany([
    order(T, `SO-${T}-1`, ist("2026-11-05"), 1500.25, { salesOrderStatus: "confirmed" }),
    order(T, `SO-${T}-2`, ist("2026-11-06"), 500, { salesOrderStatus: "closed" }),
    order(T, `SO-${T}-3`, ist("2026-11-07"), 9000, { salesOrderStatus: "draft" }), // not booked
    order(T, `SO-${T}-4`, ist("2026-11-08"), 8000, { salesOrderStatus: "void", status: "cancelled" }), // not booked
    order(T, `SO-${T}-5`, ist("2026-11-09"), 250, { status: "approved" }), // legacy confirmed
    order(T, `SO-${T}-6`, ist("2026-11-10"), 6000, { status: "draft" }), // legacy draft
    order(T, `SO-${T}-7`, ist("2026-10-31", "23:59"), 100, { salesOrderStatus: "confirmed" }), // October (IST)
  ]);
  await SalesQuotation.insertMany([
    quote(T, 1, ist("2026-11-02"), "sent", { saleOrderId: new mongoose.Types.ObjectId() }),
    quote(T, 2, ist("2026-11-04"), "invoiced"),
    quote(T, 3, ist("2026-11-06"), "sent"),
    quote(T, 4, ist("2026-11-08"), "rejected"),
    quote(T, 5, ist("2026-11-09"), "draft", { saleOrderId: new mongoose.Types.ObjectId() }), // drafts were never issued
    quote(T, 6, ist("2026-10-09"), "accepted"),
  ]);
}

const q = (metric: SeriesQuery["metric"]): SeriesQuery => ({ metric, from: "2026-10-01", to: "2026-12-31", grain: "month", compare: "none" });

/** Independent check: revenue lines (accounts 41xxxx) of posted journals with origin "sales", per IST month, in paise. */
async function revenueLinesByMonth(T: string) {
  const rev = new Set((await Account.find({ tenantId: T, code: /^41/ }).lean<any[]>()).map((x) => String(x._id)));
  const out: Record<string, number> = {};
  for (const j of await JournalEntry.find({ tenantId: T, origin: "sales", status: "posted" }).lean<any[]>()) {
    const m = new Date(j.header.date.getTime() + 5.5 * 3600_000).toISOString().slice(0, 7);
    for (const l of j.lineIds) if (rev.has(String(l.accountId))) out[m] = (out[m] ?? 0) + Math.round(l.credit * 100) - Math.round(l.debit * 100);
  }
  return out;
}

describe.skipIf(!run)("CH-08 sales metrics (disposable DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await clean();
    await seed(TF, true);
    await seed(TU, false);
  }, 120_000);
  afterAll(clean);

  it("AC-CH-08a: sales.invoiced per month = posted sales-invoice revenue lines, both D13 paths, tied to the invoices", async () => {
    const results = [];
    for (const T of [TF, TU]) {
      const [inv] = await computeSeries(T, [q("sales.invoiced")]);
      expect(chartSeriesResponseSchema.safeParse(inv).success).toBe(true);
      const lines = await revenueLinesByMonth(T);
      expect(inv.buckets.map((b) => Math.round((b.value ?? 0) * 100))).toEqual([lines["2026-10"], lines["2026-11"], lines["2026-12"]]);
      expect(inv.buckets.map((b) => b.value)).toEqual([1000.5, 2099.99, 10]); // ex-GST; draft and manual journal out
      expect(inv.stamp.reconciles).toMatchObject({ report: "sales_invoices", diff: 0, value: 3110.49 });
      expect(inv.label).toBe("Invoiced");
      results.push(inv.buckets);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it("bookings: confirmed orders ex-GST by IST order date; quote conversion over issued quotes", async () => {
    const [book, conv] = await computeSeries(TU, [q("sales.bookings"), q("sales.quote_conversion")]);
    expect(book.buckets.map((b) => b.value)).toEqual([100, 2250.25, 0]);
    expect(book.label).toBe("Bookings");
    expect(conv.unit).toBe("percent");
    expect(conv.buckets.map((b) => b.value)).toEqual([0, 50, null]); // Oct 0/1; Nov 2 of 4 issued; Dec no quotes
    expect(conv.total).toBe(40); // 2 of 5 over the range
  });

  it("route: a sales user gets the sales metrics; a finance-only user is refused them", async () => {
    const call = () => batchPOST(makeRequest("http://x/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series: [q("sales.bookings"), q("sales.invoiced")] }) }));
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "sales" } } as any);
    expect((await call()).status).toBe(200);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "finance" } } as any);
    expect((await call()).status).toBe(403);
  });
});

describe("AC-CH-08b: no Sales screen shows the word Revenue", () => {
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".tsx") ? [path.join(dir, e.name)] : []));
  it("app/sales and components/sales contain no visible 'Revenue' (comments and identifiers like netRevenue aside)", () => {
    const offenders = [...files("app/sales"), ...files("components/sales")].filter((f) => {
      const src = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      return /\bRevenue\b/.test(src);
    });
    expect(offenders).toEqual([]);
  });
});
