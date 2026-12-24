/**
 * F53 (disposable DB): inv.stock_value on the kernel stock engine. Every month end ties to the inventory accounts
 * (diff 0) and to INV-8, by warehouse, with open production as "Work in progress"; after a migration the old moves
 * stop counting on the opening day. Real posting; only auth and the AI event emitter are mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import StockQuant from "@/models/inventory/StockQuant";
import Warehouse from "@/models/inventory/Warehouse";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import { STOCK_MOVE_STATUS } from "@/lib/constants/statuses";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { postStockMoveAccounting } from "@/lib/accounting/inventory";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { applyLandedCost } from "@/lib/inventory/landedCost";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { runInventoryMigration } from "@/lib/inventory/migration";
import { createDocument, transition } from "@/lib/kernel";
import { completeProductionForMo, issueMaterialsForMo, reportOperationForMo } from "@/lib/manufacturing/mfgEngine";
import { computeSeries } from "@/lib/analytics/metrics/service";
import type { SeriesQuery } from "@/lib/analytics/metrics/contract";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
const actor = { kind: "user" as const, id: USER, role: "admin" };
const ist = (day: string, hhmm = "12:00") => new Date(`${day}T${hhmm}:00+05:30`);

async function company(T: string, flagged: boolean, kernel: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: {
    ledger: { ...(flagged ? { v2: { reports: true } } : {}) },
    kernel: { inventory: { enabled: kernel }, manufacturing: { enabled: kernel } },
  } });
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading", "manufacturing"]) });
}
const product = async (T: string, name: string) =>
  (await Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu", standard_price: 100, default_code: name }, createdBy: USER } as any))._id;
const warehouse = async (T: string, name: string) =>
  ensureDefaultLocations(T, String((await Warehouse.create({ tenantId: T, warehouseCode: name, name, capacity: 1000, createdBy: USER } as any))._id), USER);

let n = 0;
async function transfer(T: string, operation: string, at: Date, itemId: unknown, qty: number, from: any, to: any, unitCostMinor?: number) {
  const { doc } = await createDocument({ tenantId: T, docType: "inventory.transfer", actor, data: {
    operation, scheduledAt: at, partyId: new mongoose.Types.ObjectId(),
    lines: [{ itemId, qtyDemand: qty, qtyDone: qty, fromLocationId: from._id, toLocationId: to._id, ...(unitCostMinor ? { unitCostMinor } : {}) }],
  } });
  await transition({ tenantId: T, docType: "inventory.transfer", docId: String((doc as any)._id), action: "validate", payload: { doneAt: at.toISOString() }, actor, idempotencyKey: `f53-${++n}` });
  return String((doc as any)._id);
}

const value = async (T: string, to: string) =>
  (await computeSeries(T, [{ metric: "inv.stock_value", from: "2026-08-01", to, grain: "month", compare: "none" } as SeriesQuery]))[0];

/** F54: closing stock quantity and moved quantities per month, by member. */
const quantities = async (T: string, to: string) =>
  (await computeSeries(T, (["inv.stock_qty", "inv.movement_qty"] as const).map((metric) => ({ metric, from: "2026-08-01", to, grain: "month", compare: "none" }) as SeriesQuery)))
    .map((s) => s.buckets.map((b) => Object.fromEntries(Object.entries(b.series ?? {}).filter(([, v]) => v !== 0))));

describe.skipIf(!run)("F53 stock value on the kernel engine (disposable DB)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it.each([["ledger store", true], ["posted journals", false]])("ties to the inventory accounts at every month end (%s)", async (_, flagged) => {
    const T = `f53-${flagged ? "v2" : "v1"}`;
    await company(T, flagged as boolean, true);
    const [rm, fg] = [await product(T, "RM"), await product(T, "FG")];
    const [a, b] = [await warehouse(T, "WH-A"), await warehouse(T, "WH-B")];
    // August: buy 10 at 100, move 4 to B, sell 1 from A in the last minute of the month (IST).
    const receipt = await transfer(T, "receipt", ist("2026-08-05"), rm, 10, a.byKind.supplier, a.byKind.internal, 10_000);
    await transfer(T, "internal", ist("2026-08-10"), rm, 4, a.byKind.internal, b.byKind.internal);
    await transfer(T, "delivery", ist("2026-08-31", "23:59"), rm, 1, a.byKind.internal, a.byKind.customer);
    // September: freight of 50 on what is left of the receipt; 2 issued to production, with 30 of overhead and 10 of scrap.
    await applyLandedCost({ tenantId: T, transferIds: [receipt], clearingAccountId: String((await getRoleAccount(T, "grni"))._id), totalMinor: 5_000, method: "value", date: ist("2026-09-02"), actor });
    const wc = await WorkCentre.create({ tenantId: T, code: "WC", name: "Bay" } as any);
    const mo: any = await ManufacturingOrder.create({ tenantId: T, header: { name: "MO-1", productId: fg, quantity: 2 }, components_tab: [{ productId: rm, toConsume: 2, consumed: 0 }], productionStatus: "released", kernelMode: true, warehouseId: a.warehouseId } as any);
    await issueMaterialsForMo({ tenantId: T, moId: String(mo._id), occurredAt: ist("2026-09-10"), actor });
    await reportOperationForMo({ tenantId: T, moId: String(mo._id), operationSeq: 10, workCentreId: String(wc._id), goodQty: 2, overheadOverrideMinor: 3_000, scrapValueMinor: 1_000, occurredAt: ist("2026-09-11"), actor });
    // October: 1 of 2 finished and the order closed, so half of the cost is written off.
    await completeProductionForMo({ tenantId: T, moId: String(mo._id), completedQty: 1, closeOrder: true, occurredAt: ist("2026-10-01", "00:00"), actor });

    const [aug, sep, oct] = [await value(T, "2026-08-31"), await value(T, "2026-09-30"), await value(T, "2026-10-31")];
    // A: 5 left at 500, +50 freight, 2 of 5 issued (220) = 330. WIP: 220 + 30 - 10 = 240, half finished into A.
    expect(oct.buckets.map((x) => x.series)).toEqual([
      { "WH-A": 500, "WH-B": 400, "Work in progress": 0 },
      { "WH-A": 330, "WH-B": 400, "Work in progress": 240 },
      { "WH-A": 450, "WH-B": 400, "Work in progress": 0 },
    ]);
    expect(oct.buckets.map((x) => x.value)).toEqual([900, 970, 850]);
    for (const [s, v] of [[aug, 900], [sep, 970], [oct, 850]] as const) {
      expect(s).toMatchObject({ state: "ok", total: v, stamp: { reconciles: { line: "bs.line.inventories", value: v, diff: 0 } } });
    }
    expect((await checkExtendedInvariants(T)).inv8).toMatchObject({ ok: true, valuationTotalMinor: 85_000 });

    // F54: a stock count loses 1 in B, then the quantity chart equals what the stock engine holds.
    await transfer(T, "adjustment", ist("2026-10-05"), rm, 1, b.byKind.internal, b.byKind.adjustment);
    const [onHand, moved] = await quantities(T, "2026-10-31");
    expect(onHand).toEqual([{ "WH-A": 5, "WH-B": 4 }, { "WH-A": 3, "WH-B": 4 }, { "WH-A": 4, "WH-B": 3 }]);
    expect(moved).toEqual([{ Receipts: 10, "Internal transfers": 4, Deliveries: 1 }, { Production: 2 }, { Production: 1, Adjustments: -1 }]);
    const [held] = await StockQuant.aggregate([{ $match: { tenantId: T } }, { $group: { _id: null, n: { $sum: "$onHand" } } }]);
    expect(held.n).toBe(7);
  }, 90_000);

  it("keeps the old history of a migrated company and counts its stock once", async () => {
    const T = "f53-migrated";
    await company(T, true, false);
    const item = await product(T, "RM");
    await Warehouse.create({ tenantId: T, warehouseCode: "WH-A", name: "WH-A", capacity: 1000, createdBy: USER } as any);
    const move: any = await StockMove.create({ tenantId: T, reference: "OLD-1", moveType: "incoming", destinationLocation: { warehouseName: "WH-A" }, effectiveDate: ist("2026-08-05"),
      moveStatus: STOCK_MOVE_STATUS.MOVE_EXECUTED, lines: [{ productId: item, productName: "RM", demand: 10, done: 10, unitCost: 100 }] });
    await postStockMoveAccounting({ move, tenantId: T, createdBy: USER });
    move.moveStatus = STOCK_MOVE_STATUS.ACCOUNTING_CREATED;
    await move.save();
    await Stock.collection.insertOne({ tenantId: T, product: item, quantity: 8, type: "in", warehouse: "WH-A", createdAt: ist("2026-08-05") } as any);
    // The migration asks for a cleared inventory balance first.
    const [stock, suspense] = [await getRoleAccount(T, "inventory"), await getRoleAccount(T, "suspense")];
    await createPostedJournalEntry({ tenantId: T, origin: "manual", createdBy: USER, header: { name: "CLEAR-1", journalType: "general", date: ist("2026-09-15") }, lineIds: [
      { accountId: suspense._id, name: "Clear old stock", debit: 1000, credit: 0 }, { accountId: stock._id, name: "Clear old stock", debit: 0, credit: 1000 },
    ] } as any);
    await runInventoryMigration({ tenantId: T, actor, apply: true, cutOverDate: ist("2026-09-15") });

    const s = await value(T, "2026-10-31");
    expect(s.buckets.map((x) => x.value)).toEqual([1000, 800, 800]);
    expect(s).toMatchObject({ state: "ok", stamp: { reconciles: { value: 800, diff: 0 } } });
    // F54: 8 on hand before and after the move to the new engine; re-booking it is not a movement.
    const [onHand, moved] = await quantities(T, "2026-10-31");
    expect(onHand).toEqual([{ "WH-A": 8 }, { "WH-A": 8 }, { "WH-A": 8 }]);
    expect(moved).toEqual([{ Receipts: 10 }, {}, {}]);
  }, 90_000);
});
