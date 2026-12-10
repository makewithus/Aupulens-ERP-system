/**
 * CH-09 (PRD §63.6).
 * AC-CH-09a (disposable DB): Inventory analytics counts every record on the server (200 orders, 50 batches),
 *   not the first page of a paged list; movement quantities cover every executed move.
 * AC-CH-09b (disposable DB): inv.stock_value = the valued stock moves, by warehouse, and ties to the inventory
 *   control account on the balance sheet (diff 0) on both D13 paths; inv.stock_qty reads the Stock ledger (C-07 signs).
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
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
import StockMove from "@/models/inventory/StockMove";
import Stock from "@/models/inventory/Stock";
import InventoryOrder from "@/models/inventory/InventoryOrder";
import Batch from "@/models/inventory/Batch";
import { DOCUMENT_STATUS_VALUES, BATCH_STATUS_VALUES, STOCK_MOVE_STATUS } from "@/lib/constants/statuses";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";
import { computeSeries } from "@/lib/analytics/metrics/service";
import { chartSeriesResponseSchema, type SeriesQuery } from "@/lib/analytics/metrics/contract";
import { GET as statusGET } from "@/app/api/inventory/analytics/status/route";
import { POST as batchPOST } from "@/app/api/analytics/v1/batch/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TF = "t-ch09-flagged";
const TU = "t-ch09-legacy";
const TENANTS = [TF, TU];
const USER = new mongoose.Types.ObjectId().toString();
const PRODUCT = new mongoose.Types.ObjectId();
const ist = (day: string, hhmm = "12:00") => new Date(`${day}T${hhmm}:00+05:30`);

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q), JournalLine.deleteMany(q),
    LedgerBalance.deleteMany(q), StockMove.deleteMany(q), Stock.deleteMany(q), InventoryOrder.deleteMany(q), Batch.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

const loc = (w?: string) => (w ? { warehouseName: w } : {});
let n = 0;
/** A stock move taken to accounting_created the way the inventory flow does it (real posting). */
async function move(T: string, moveType: string, date: Date, qty: number, unitCost: number, from?: string, to?: string, totalValue?: number) {
  const m: any = await StockMove.create({
    tenantId: T, reference: `MV-${T}-${++n}`, moveType, sourceLocation: loc(from), destinationLocation: loc(to), effectiveDate: date,
    moveStatus: STOCK_MOVE_STATUS.MOVE_EXECUTED,
    lines: [{ productId: PRODUCT, productName: "Lens blank", demand: Math.abs(qty), done: qty, unitCost }],
    ...(totalValue ? { valuation: { method: "standard", totalValue } } : {}),
  });
  const r = await postStockMoveAccounting({ move: m, tenantId: T, createdBy: USER });
  m.accounting = { journalEntryId: r.journalEntryId, debitAccount: r.debitAccount, creditAccount: r.creditAccount, createdAt: date };
  m.moveStatus = STOCK_MOVE_STATUS.ACCOUNTING_CREATED;
  await m.save();
}

async function seed(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  await move(T, "incoming", ist("2026-11-05"), 10, 100, undefined, "WH-A"); // A +1000
  await move(T, "incoming", ist("2026-11-06"), 5, 1, undefined, "WH-B", 2500.55); // B +2500.55 (valuation wins)
  await move(T, "outgoing", ist("2026-11-30", "23:59"), 3, 100, "WH-A"); // A −300, last minute of November (IST)
  await move(T, "adjustment", ist("2026-12-01", "00:00"), 2, 10, undefined, "WH-B"); // count gain B +20, December (IST)
  await move(T, "internal", ist("2026-12-02"), 1, 100, "WH-A", "WH-B"); // A −100 / B +100, no journal
  // Not valued yet: counted in movements, never in value.
  await StockMove.create({ tenantId: T, reference: `MV-${T}-x`, moveType: "incoming", destinationLocation: loc("WH-A"), effectiveDate: ist("2026-11-10"),
    moveStatus: STOCK_MOVE_STATUS.MOVE_EXECUTED, lines: [{ productId: PRODUCT, productName: "Lens blank", demand: 7, done: 7, unitCost: 1000 }] });
  await StockMove.create({ tenantId: T, reference: `MV-${T}-d`, moveType: "incoming", destinationLocation: loc("WH-A"), effectiveDate: ist("2026-11-11"),
    moveStatus: STOCK_MOVE_STATUS.REQUESTED, lines: [{ productId: PRODUCT, productName: "Lens blank", demand: 99, unitCost: 1000 }] });

  const row = (warehouse: string | undefined, type: string, quantity: number, day: string, extra: Record<string, unknown> = {}) => ({
    tenantId: T, product: PRODUCT, quantity, type, reference: "R", createdAt: ist(day), updatedAt: ist(day), ...(warehouse ? { warehouse } : {}), ...extra,
  });
  await Stock.collection.insertMany([
    row("WH-A", "in", 10, "2026-11-05"),
    row("WH-A", "out", -3, "2026-11-30"), // stock-move convention: stored negative
    row("WH-A", "out", 1, "2026-12-02"), // transfer convention: stored positive, still an outflow
    row("WH-B", "in", 1, "2026-12-02"),
    row("WH-B", "adjustment", -2, "2026-12-03"),
    row(undefined, "in", 4, "2026-11-08"), // no warehouse recorded
    row("WH-A", "in", 50, "2026-11-09", { isReserved: true }), // reservation: not on hand
  ]);
}

const q = (metric: SeriesQuery["metric"], extra: Partial<SeriesQuery> = {}): SeriesQuery =>
  ({ metric, from: "2026-10-01", to: "2026-12-31", grain: "month", compare: "none", ...extra }) as SeriesQuery;

describe.skipIf(!run)("CH-09 inventory metrics (disposable DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await clean();
    await seed(TF, true);
    await seed(TU, false);
  }, 120_000);
  afterAll(clean);

  it("AC-CH-09b: stock value by warehouse ties to the inventory control account, both D13 paths", async () => {
    const results = [];
    for (const T of [TF, TU]) {
      const [val] = await computeSeries(T, [q("inv.stock_value")]);
      expect(chartSeriesResponseSchema.safeParse(val).success).toBe(true);
      expect(val.buckets.map((b) => b.value)).toEqual([0, 3200.55, 3220.55]); // closing balance per IST month
      expect(val.buckets[1].series).toEqual({ "WH-A": 700, "WH-B": 2500.55 });
      expect(val.buckets[2].series).toEqual({ "WH-A": 600, "WH-B": 2620.55 }); // the transfer moves value, net 0
      expect(val.stamp.reconciles).toMatchObject({ report: "bs", line: "bs.line.inventories", value: 3220.55, diff: 0 });
      results.push(val.buckets);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it("stock quantity from the Stock ledger by warehouse (signs per C-07, reservations out); movements by type", async () => {
    const [qty, mv] = await computeSeries(TU, [q("inv.stock_qty"), q("inv.movement_qty")]);
    expect(qty.buckets.map((b) => b.value)).toEqual([0, 11, 9]);
    expect(qty.buckets[2].series).toEqual({ "WH-A": 6, "WH-B": -1, Unassigned: 4 });
    // Every executed move counts, valued or not (the 7-unit receipt is executed but not yet valued); drafts never.
    expect(mv.buckets[1].series).toEqual({ Receipts: 22, Deliveries: 3, Adjustments: 0, "Internal transfers": 0 });
    expect(mv.buckets[2].series).toEqual({ Receipts: 0, Deliveries: 0, Adjustments: 2, "Internal transfers": 1 });
    expect(mv.total).toBe(28);
  });

  it("AC-CH-09a: order and batch counts cover every record, not the first page", async () => {
    await InventoryOrder.collection.insertMany(Array.from({ length: 200 }, (_, i) => ({
      tenantId: TF, orderNumber: `IO-${i}`, customerName: "C", orderDate: new Date(), expectedDeliveryDate: new Date(), items: [],
      totalAmount: 1, status: DOCUMENT_STATUS_VALUES[i % DOCUMENT_STATUS_VALUES.length], warehouse: "WH-A", createdBy: new mongoose.Types.ObjectId(),
    })));
    await Batch.collection.insertMany(Array.from({ length: 50 }, (_, i) => ({
      tenantId: TF, batchNumber: `B-${i}`, lotNumber: `L-${i}`, itemCode: "X", itemName: "X", quantity: 1, manufactureDate: new Date(),
      warehouse: "WH-A", status: BATCH_STATUS_VALUES[i % BATCH_STATUS_VALUES.length], createdBy: new mongoose.Types.ObjectId(),
    })));
    await InventoryOrder.collection.insertOne({ tenantId: TU, orderNumber: "IO-other", status: "draft" }); // other workspace
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "inventory" } } as any);
    const res = await statusGET();
    expect(res.status).toBe(200);
    const body = await res.json();
    const sum = (r: Array<{ count: number }>) => r.reduce((s, x) => s + x.count, 0);
    expect(sum(body.orders)).toBe(200);
    expect(sum(body.batches)).toBe(50);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "sales" } } as any);
    expect((await statusGET()).status).toBe(401);
  });

  it("route: an inventory user gets the inventory metrics; a sales-only user is refused them", async () => {
    const call = () => batchPOST(makeRequest("http://x/api/analytics/v1/batch", { method: "POST", body: JSON.stringify({ series: [q("inv.stock_value"), q("inv.movement_qty")] }) }));
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "inventory" } } as any);
    expect((await call()).status).toBe(200);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: TF, role: "sales" } } as any);
    expect((await call()).status).toBe(403);
  });
});
