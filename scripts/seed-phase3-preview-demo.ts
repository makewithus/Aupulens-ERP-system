/**
 * Phase 3 Preview demo data: posted cash receipts/expenses (14 months) and sales orders (7 months) so the analytics
 * charts have something to show. FOR THE OWNER TO RUN, on a test workspace (e.g. default-tenant). Claude never runs it
 * (D-01: Claude doesn't touch the owner's database).
 *
 *   npx tsx scripts/seed-phase3-preview-demo.ts --confirm-db=<database name> --tenant=default-tenant
 *   npx tsx scripts/cleanup-phase3-preview-demo.ts --confirm-db=<database name> --tenant=default-tenant   (removes it)
 *
 * Everything it creates is marked: journal and sales-order names start with "DEMO-P3-", journals carry
 * header.ref "DEMO-P3", the customer is "DEMO-P3 Demo Customer". It creates no accounts and changes no existing record.
 * It builds journals with the posting module's own payload/balance validation (without the AI Runtime event), skips dates in locked periods, refuses to run twice, and is
 * deterministic (same data every run). Includes IST boundary cases: 00:30 IST on the 1st of each month,
 * 23:30 IST 31 Dec / 00:15 IST 1 Jan, 23:50 IST 31 Mar / 00:10 IST 1 Apr.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";
import Account from "../models/finance/Account";
import JournalEntry from "../models/finance/JournalEntry";
import SaleOrder from "../models/sales/SaleOrder";
import Customer from "../models/sales/Customer";
import User from "../models/auth/User";
import { buildJournalEntryPayload } from "../lib/accounting/posting";
import { DOCUMENT_STATUS, VOUCHER_STATUS } from "../lib/constants/statuses";
import { assertTransactionNotLocked } from "../lib/accounting/transactionLock";

export const DEMO_PREFIX = "DEMO-P3-";
export const DEMO_REF = "DEMO-P3";
export const DEMO_CUSTOMER = "DEMO-P3 Demo Customer";
const DAY = 86_400_000;
const IST_OFFSET = 5.5 * 3_600_000;

/** A UTC instant for an IST wall-clock time. */
const ist = (y: number, m: number, d: number, h = 12, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min) - IST_OFFSET);

function rng(seed = 2026) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

export function tenantArg(argv = process.argv) {
  const tenant = argv.find((a) => a.startsWith("--tenant="))?.slice("--tenant=".length);
  if (!tenant) throw new Error("Refusing to run: pass --tenant=<workspace tenantId> (e.g. --tenant=default-tenant).");
  return tenant;
}

/** The demo plan, without touching the database (the dates are IST wall-clock times, so the result is TZ-independent). */
export function buildPlan(now = new Date()) {
  const r = rng();
  const journals: { name: string; date: Date; kind: "receipt" | "expense"; amount: number; note: string }[] = [];
  const add = (kind: "receipt" | "expense", date: Date, amount: number, note: string) => {
    if (date.getTime() <= now.getTime()) journals.push({ name: `${DEMO_PREFIX}${kind === "receipt" ? "RCPT" : "EXP"}-${journals.length + 1}`, date, kind, amount: Math.round(amount), note });
  };
  const start = new Date(now.getTime() - 425 * DAY);
  for (let t = start.getTime(); t <= now.getTime(); t += DAY) {
    const d = new Date(t + IST_OFFSET); // IST calendar day
    const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    const daysAgo = Math.floor((now.getTime() - t) / DAY);
    if (daysAgo >= 40 && daysAgo < 50) continue; // a 10-day gap: visible on the time-proportional axis
    const season = 1 + 0.35 * Math.sin((m / 12) * 2 * Math.PI) + (425 - daysAgo) / 900; // gentle trend
    if (r() < 0.6) add("receipt", ist(y, m, day, 11, Math.floor(r() * 50)), (8_000 + r() * 45_000) * season, "Customer receipt");
    if (r() < 0.25) add("expense", ist(y, m, day, 15), (3_000 + r() * 20_000) * season, "Operating expense");
    if (day === 1) {
      add("receipt", ist(y, m, 1, 0, 30), 5_000 + r() * 5_000, "IST boundary: 00:30 on the 1st"); // must land on the 1st, not the previous month
      add("expense", ist(y, m, 1, 10), 25_000, "Monthly rent");
    }
    if (m === 12 && day === 31) add("receipt", ist(y, 12, 31, 23, 30), 11_111, "IST boundary: 23:30 on 31 Dec");
    if (m === 1 && day === 1) add("receipt", ist(y, 1, 1, 0, 15), 22_222, "IST boundary: 00:15 on 1 Jan");
    if (m === 3 && day === 31) add("receipt", ist(y, 3, 31, 23, 50), 33_333, "IST boundary: 23:50 on 31 Mar (FY end)");
    if (m === 4 && day === 1) add("receipt", ist(y, 4, 1, 0, 10), 44_444, "IST boundary: 00:10 on 1 Apr (FY start)");
  }

  const orders: { name: string; createdAt: Date; status: string; amount: number; qty: number }[] = [];
  const orderStart = new Date(now.getTime() - 210 * DAY);
  for (let t = orderStart.getTime(); t <= now.getTime(); t += DAY) {
    const d = new Date(t + IST_OFFSET);
    const count = Math.floor(r() * 3); // 0-2 orders a day
    for (let i = 0; i < count; i++) {
      const p = r();
      const status = p < 0.75 ? "approved" : p < 0.9 ? "draft" : "cancelled";
      const qty = 1 + Math.floor(r() * 9);
      const price = 1_500 + Math.round(r() * 8_500);
      const createdAt = ist(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 9 + Math.floor(r() * 9), Math.floor(r() * 60));
      if (createdAt.getTime() <= now.getTime()) orders.push({ name: `${DEMO_PREFIX}SO-${orders.length + 1}`, createdAt, status, amount: qty * price, qty });
    }
  }
  return { journals, orders };
}

async function main() {
  assertScriptTarget({ devOnly: false });
  const tenantId = tenantArg();
  await connectDB();

  if (await JournalEntry.exists({ tenantId, "header.name": { $regex: `^${DEMO_PREFIX}` } })) {
    throw new Error("Demo data is already there. Run scripts/cleanup-phase3-preview-demo.ts first if you want to re-seed.");
  }
  const admin = (await User.findOne({ tenantId, role: "admin" }).select("_id").lean()) as any;
  if (!admin) throw new Error(`No admin user in tenant ${tenantId}: nothing to attribute the demo records to.`);
  // Post only to active leaf accounts (never to a heading such as "4000 Income" that has child accounts).
  const leaf = async (filter: object, prefer?: RegExp, exclude?: RegExp) => {
    const rows = (await Account.find({ tenantId, status: { $ne: "inactive" }, ...filter }).sort({ code: 1 }).lean()) as any[];
    const leaves: any[] = [];
    for (const a of rows) {
      if (exclude?.test(a.name ?? "")) continue;
      if (!(await Account.exists({ tenantId, parentId: a._id }))) leaves.push(a);
    }
    return (prefer && leaves.find((a) => prefer.test(a.name ?? ""))) || leaves[0];
  };
  const cash =
    (await leaf({ account_type: "asset_cash" })) ||
    (await leaf({}, /petty cash|cash|bank/i));
  const income =
    (await leaf({ internal_group: "income", account_type: "income" }, /sales|revenue/i)) ||
    (await leaf({}, /^(Sales|General Income)$/i));
  // An operating expense: not COGS (5100 / expense_direct_cost), depreciation or salary.
  const expense =
    (await leaf({ internal_group: "expense", account_type: "expense", code: { $ne: "5100" } }, /rent|office|general|operating|admin/i, /salar|wage|payroll/i)) ||
    (await leaf({}, /rent expense|office supplies|advertising/i, /salar|wage|payroll|cogs|cost of goods/i));
  if (!cash || !income || !expense) {
    throw new Error("The workspace needs a cash, an income and an expense account (seed its chart of accounts first). Nothing was written.");
  }
  console.log(`Accounts: cash ${cash.code} ${cash.name}, income ${income.code} ${income.name}, expense ${expense.code} ${expense.name}`);

  const { journals, orders } = buildPlan();
  let posted = 0, locked = 0;
  for (const j of journals) {
    try {
      await assertTransactionNotLocked(tenantId, "accountant", j.date);
    } catch {
      locked++;
      continue;
    }
    const [debit, credit] = j.kind === "receipt" ? [cash._id, income._id] : [expense._id, cash._id];
    // Same payload and balance validation as createPostedJournalEntry, saved without emitting "journal.posted":
    // demo journals must not wake AI Runtime workflows (which could call the real model).
    const payload = await buildJournalEntryPayload({
      tenantId,
      createdBy: String(admin._id),
      header: { name: j.name, date: j.date, journalType: "general", ref: DEMO_REF },
      voucherType: "journal",
      status: DOCUMENT_STATUS.POSTED,
      voucherStatus: VOUCHER_STATUS.POSTED,
      approvalRequired: false,
      lineIds: [
        { accountId: debit, label: `${DEMO_REF} ${j.note}`, debit: j.amount, credit: 0 },
        { accountId: credit, label: `${DEMO_REF} ${j.note}`, debit: 0, credit: j.amount },
      ],
    } as any);
    await JournalEntry.create(payload);
    posted++;
  }
  console.log(`Journals: ${posted} posted, ${locked} skipped (locked period).`);

  const customer =
    ((await Customer.findOne({ tenantId, "header.name": DEMO_CUSTOMER }).lean()) as any) ??
    (await Customer.create({ tenantId, header: { name: DEMO_CUSTOMER }, createdBy: admin._id }));
  for (const o of orders) {
    const doc = await SaleOrder.create({
      tenantId,
      status: o.status,
      header: { name: o.name, partnerId: customer._id, dateOrder: o.createdAt },
      orderLines: [{ name: "DEMO-P3 Demo item", productQty: o.qty, priceUnit: o.amount / o.qty, priceSubtotal: o.amount }],
      totals: { amountUntaxed: o.amount, amountTax: 0, amountTotal: o.amount },
      createdAt: o.createdAt,
    });
    // Back-date creation (the charts group orders by createdAt); only on the record just created.
    await SaleOrder.collection.updateOne({ _id: doc._id, tenantId }, { $set: { createdAt: o.createdAt } });
  }
  console.log(`Sales orders: ${orders.length} created (about 75% approved, 15% draft, 10% cancelled).`);
  await mongoose.disconnect();
}

if (process.argv[1]?.includes("seed-phase3-preview-demo")) {
  main().catch(async (e) => {
    console.error(e instanceof Error ? e.message : e);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}
