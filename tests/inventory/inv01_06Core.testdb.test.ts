import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Product from "@/models/inventory/Product";
import ItemMaster from "@/models/shared/ItemMaster";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { consumeLayersPure, rebuildStockQuants } from "@/lib/inventory/valuation";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, transition } from "@/lib/kernel";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";
import { GET as quantsGET } from "@/app/api/v2/inventory/quants/route";
import { GET as movesGET } from "@/app/api/v2/inventory/moves/route";
import { GET as valuationGET } from "@/app/api/v2/inventory/valuation/route";
import { GET as atpGET } from "@/app/api/v2/inventory/atp/route";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { assertValidReceiptPartner } from "@/lib/inventory/transferEngine";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { inventoryMetrics } from "@/lib/inventory/summaryMetrics";
import { GET as stockGET, POST as stockPOST } from "@/app/api/inventory/stock/route";
import { POST as stockMovePOST } from "@/app/api/inventory/stock-moves/route";
import { POST as legacyTransferPOST } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as legacyTransferPATCH } from "@/app/api/inventory/operations/transfers/[id]/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe("INV-03 pure rounding & valuation invariants", () => {
  it("moving_average exact-paise depletion never leaks or invents 1 paisa across uneven prime layers", () => {
    const layers = [
      { id: "L1", at: new Date("2025-04-01"), qtyRemaining: 7, unitCostMinor: 333, valueRemainingMinor: 2331 },
      { id: "L2", at: new Date("2025-04-02"), qtyRemaining: 11, unitCostMinor: 419, valueRemainingMinor: 4609 },
      { id: "L3", at: new Date("2025-04-03"), qtyRemaining: 13, unitCostMinor: 507, valueRemainingMinor: 6591 },
    ];
    const beforeTotal = layers.reduce((s, l) => s + l.valueRemainingMinor, 0);

    // Draw 17 of 31 units -> exact residual invariant holds
    const draw1 = consumeLayersPure(layers, 17, "moving_average");
    const after1 = layers.map((l) => {
      const upd = draw1.updatedLayers.find((u) => u.id === l.id);
      return upd
        ? { ...l, qtyRemaining: upd.qtyRemaining, valueRemainingMinor: upd.valueRemainingMinor }
        : l;
    });
    const after1Total = after1.reduce((s, l) => s + l.valueRemainingMinor, 0);
    expect(after1Total).toBe(beforeTotal - draw1.layerCostMinor);
    for (const l of after1.filter((x) => x.qtyRemaining === 0)) {
      expect(l.valueRemainingMinor).toBe(0);
    }

    // Draw remaining 14 -> drains completely to exact 0
    const draw2 = consumeLayersPure(after1, 14, "moving_average");
    expect(draw2.layerCostMinor).toBe(after1Total);
  });
});

describe.skipIf(!runDb)("Stage 7 Wave 1 Batch 7A — INV-01..06 Core (27183)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function setupInventoryTenant(suffix: string, opts: { kernelEnabled?: boolean } = {}) {
    const T = `t-inv-${suffix}-${newOid().toString()}`;
    const userId = String(newOid());
    await Organization.create({
      name: `InvCo ${suffix}`,
      subdomain: T,
      ownerUserId: userId,
      settings: {
        country: "IN",
        timezone: "Asia/Kolkata",
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        ...(opts.kernelEnabled ? { kernel: { inventory: { enabled: true } } } : {}),
      },
    });
    await applyStartingChart({
      tenantId: T,
      createdBy: userId,
      rows: inStartingChart(["manufacturing"]),
    });

    const invAcc = await Account.findOne({ tenantId: T, accountClass: "inventory" }).lean<any>();
    const cogsAcc = await Account.findOne({ tenantId: T, accountClass: "material_cost" }).lean<any>();
    const grniAcc = await Account.findOne({ tenantId: T, accountClass: "accrued_expense" }).lean<any>();
    const invChangeAcc = await Account.findOne({ tenantId: T, accountClass: "inventory_change" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    await setRoleAccount(T, "inventory", String(invAcc._id), { userId });
    await setRoleAccount(T, "cogs", String(cogsAcc._id), { userId });
    await setRoleAccount(T, "grni", String(grniAcc._id), { userId });
    if (invChangeAcc) await setRoleAccount(T, "inventory_change", String(invChangeAcc._id), { userId });

    const { warehouseId, byKind } = await ensureDefaultLocations(T, undefined, userId);
    const actor = { kind: "user" as const, id: userId, role: "inventory", name: "Warehouse Ops" };
    return { T, userId, actor, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc };
  }

  it("GT-INV-1 (moving_average & FIFO): exact ledger tie, 4 append-only stock_moves, INSUFFICIENT_STOCK block, ATP, & rebuildStockQuants", async () => {
    const { T, userId, actor, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc } = await setupInventoryTenant("gtinv1", { kernelEnabled: true });

    const itemAvg = await ItemMaster.create({
      tenantId: T,
      code: "SB-10",
      name: "Optical Blank SB-10",
      nameNorm: "optical blank sb 10",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "9001",
      gstRate: 18,
      accounts: {
        inventory: invAcc._id,
        cogs: cogsAcc._id,
        revenue: revAcc._id,
        price_variance: cogsAcc._id,
      },
      status: "active",
    });

    const itemFifo = await ItemMaster.create({
      tenantId: T,
      code: "SB-10-FIFO",
      name: "FIFO Blank",
      nameNorm: "fifo blank",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "fifo",
      hsnSac: "9001",
      gstRate: 18,
      accounts: {
        inventory: invAcc._id,
        cogs: cogsAcc._id,
        revenue: revAcc._id,
        price_variance: cogsAcc._id,
      },
      status: "active",
    });

    // Helper to create + validate transfer
    const execTransfer = async (
      op: "receipt" | "delivery",
      itemId: string,
      qty: number,
      dateIso: string,
      unitCostMinor?: number,
    ) => {
      const { doc } = await createDocument({
        tenantId: T,
        docType: "inventory.transfer",
        actor,
        data: {
          operation: op,
          warehouseId: String(warehouseId),
          scheduledAt: new Date(dateIso),
          lines: [{
            itemId,
            qtyDemand: qty,
            qtyDone: qty,
            ...(unitCostMinor !== undefined ? { unitCostMinor } : {}),
            fromLocationId: String(op === "receipt" ? byKind.supplier._id : byKind.internal._id),
            toLocationId: String(op === "receipt" ? byKind.internal._id : byKind.customer._id),
          }],
        },
      });
      return transition({
        tenantId: T,
        docType: "inventory.transfer",
        docId: String(doc._id),
        action: "validate",
        actor,
        idempotencyKey: `val-${doc._id}`,
        payload: { doneAt: dateIso },
      });
    };

    // Moving average GT-INV-1 sequence (100@300 -> out 10 -> in 60@320 -> out 50)
    await execTransfer("receipt", String(itemAvg._id), 100, "2025-10-01T10:00:00Z", 300_00);
    await execTransfer("delivery", String(itemAvg._id), 10, "2025-10-02T10:00:00Z");
    await execTransfer("receipt", String(itemAvg._id), 60, "2025-10-03T10:00:00Z", 320_00);
    const step4Avg = await execTransfer("delivery", String(itemAvg._id), 50, "2025-10-04T10:00:00Z");

    const jeAvg4 = await JournalEntry.findById(step4Avg.doc.journalEntryId).lean<any>();
    const drCogsAvg4 = jeAvg4.lineIds.filter((l: any) => String(l.accountId) === String(cogsAcc._id)).reduce((s: number, l: any) => s + l.debit, 0);
    expect(drCogsAvg4).toBe(15400); // 50 * ₹308 = ₹15,400

    // FIFO GT-INV-1 sequence (100@300 -> out 10 -> in 60@320 -> out 50)
    await execTransfer("receipt", String(itemFifo._id), 100, "2025-10-01T11:00:00Z", 300_00);
    await execTransfer("delivery", String(itemFifo._id), 10, "2025-10-02T11:00:00Z");
    await execTransfer("receipt", String(itemFifo._id), 60, "2025-10-03T11:00:00Z", 320_00);
    const step4Fifo = await execTransfer("delivery", String(itemFifo._id), 50, "2025-10-04T11:00:00Z");

    const jeFifo4 = await JournalEntry.findById(step4Fifo.doc.journalEntryId).lean<any>();
    const drCogsFifo4 = jeFifo4.lineIds.filter((l: any) => String(l.accountId) === String(cogsAcc._id)).reduce((s: number, l: any) => s + l.debit, 0);
    expect(drCogsFifo4).toBe(15000); // 50 * ₹300 FIFO = ₹15,000

    // Verify 4 append-only moves for SB-10 & append-only guard blocks mutations
    const sb10Moves = await StockLedgerMove.find({ tenantId: T, itemId: itemAvg._id }).lean();
    expect(sb10Moves).toHaveLength(4);
    await expect(StockLedgerMove.deleteOne({ _id: sb10Moves[0]._id })).rejects.toThrow(/append-only/i);

    // Reserve 20 of SB-10 -> available = 80; attempting delivery of 101 fails with INSUFFICIENT_STOCK
    const { doc: resDoc } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor,
      data: {
        operation: "delivery",
        warehouseId: String(warehouseId),
        scheduledAt: new Date("2025-10-05T10:00:00Z"),
        lines: [{
          itemId: String(itemAvg._id),
          qtyDemand: 20,
          qtyDone: 20,
          fromLocationId: String(byKind.internal._id),
          toLocationId: String(byKind.customer._id),
        }],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(resDoc._id),
      action: "reserve",
      actor,
      idempotencyKey: `res-${resDoc._id}`,
    });

    const { doc: badDel } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor,
      data: {
        operation: "delivery",
        warehouseId: String(warehouseId),
        scheduledAt: new Date("2025-10-05T11:00:00Z"),
        lines: [{
          itemId: String(itemAvg._id),
          qtyDemand: 101,
          qtyDone: 101,
          fromLocationId: String(byKind.internal._id),
          toLocationId: String(byKind.customer._id),
        }],
      },
    });
    await expect(
      transition({
        tenantId: T,
        docType: "inventory.transfer",
        docId: String(badDel._id),
        action: "validate",
        actor,
        idempotencyKey: `fail-${badDel._id}`,
      }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED", message: expect.stringContaining("INSUFFICIENT_STOCK") });
    expect(await StockLedgerMove.countDocuments({ tenantId: T, itemId: itemAvg._id })).toBe(4);

    // HTTP endpoints via withApiRoute
    vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "inventory" } } as any);

    const valRes = await valuationGET(makeRequest("http://localhost/api/v2/inventory/valuation") as any);
    expect(valRes.status).toBe(200);
    const valBody = await valRes.json();
    // 30,800 (avg: 3_080_000p) + 31,200 (fifo: 3_120_000p) = 62,000 (6_200_000p)
    expect(valBody.valuationTotalMinor).toBe(6_200_000);
    expect(valBody.glTotalMinor).toBe(6_200_000);
    expect(valBody.tiesOut).toBe(true);

    const atpWithDraft = await (await atpGET(makeRequest(`http://localhost/api/v2/inventory/atp?itemId=${itemAvg._id}&date=2025-10-06T00:00:00Z`) as any)).json();
    expect(atpWithDraft.onHand).toBe(100);
    expect(atpWithDraft.reserved).toBe(20);
    expect(atpWithDraft.available).toBe(80);
    expect(atpWithDraft.outgoingScheduled).toBe(101);
    expect(atpWithDraft.atp).toBe(0);

    // Cancelling the unvalidated draft restores ATP to available (80)
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(badDel._id),
      action: "cancel",
      actor,
      idempotencyKey: `can-${badDel._id}`,
    });
    const atpRes = await atpGET(makeRequest(`http://localhost/api/v2/inventory/atp?itemId=${itemAvg._id}&date=2025-10-06T00:00:00Z`) as any);
    const atpBody = await atpRes.json();
    expect(atpBody.onHand).toBe(100);
    expect(atpBody.reserved).toBe(20);
    expect(atpBody.available).toBe(80);
    expect(atpBody.atp).toBe(80);

    // Cancel reservation frees available + ATP to 100 cleanly
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(resDoc._id),
      action: "cancel",
      actor,
      idempotencyKey: `can-${resDoc._id}`,
    });
    const atpAfterCancel = await (await atpGET(makeRequest(`http://localhost/api/v2/inventory/atp?itemId=${itemAvg._id}`) as any)).json();
    expect(atpAfterCancel.reserved).toBe(0);
    expect(atpAfterCancel.available).toBe(100);
    expect(atpAfterCancel.atp).toBe(100);

    const qBefore = await StockQuant.find({ tenantId: T }).sort({ itemId: 1 }).lean<any[]>();
    await rebuildStockQuants(T);
    const qAfter = await StockQuant.find({ tenantId: T }).sort({ itemId: 1 }).lean<any[]>();
    expect(qAfter.map((q) => [q.onHand, q.reserved, q.valueMinor])).toEqual(
      qBefore.map((q) => [q.onHand, q.reserved, q.valueMinor]),
    );

    const movesRes = await (await movesGET(makeRequest(`http://localhost/api/v2/inventory/moves?itemId=${itemAvg._id}`) as any)).json();
    expect(movesRes.items).toHaveLength(4);
    expect(movesRes.items[0].runningQty).toBe(100);
    expect(movesRes.items[0].runningValueMinor).toBe(3_080_000);

    const quantsRes = await (await quantsGET(makeRequest(`http://localhost/api/v2/inventory/quants?includeLocations=1`) as any)).json();
    expect(quantsRes.kernelEnabled).toBe(true);
    expect(quantsRes.locations.length).toBeGreaterThanOrEqual(8);

    // Books-health INV-8 / INV-GL passes with exact tie
    const ext = await checkExtendedInvariants(T);
    expect(ext.inv8.informational).toBe(false);
    expect(ext.inv8.ok).toBe(true);
    expect(ext.inv8.diffMinor).toBe(0);
    expect(grniAcc).toBeTruthy();
  }, 60_000);

  it("INV-04 branch transfer & legacy /transfers IM5 translation + REG-05/08 safety guards", async () => {
    // 1. Default legacy tenant (kernel.inventory.enabled OFF) enforces REG-05 & REG-08
    const leg = await setupInventoryTenant("leg-guards", { kernelEnabled: false });
    vi.mocked(auth).mockResolvedValue({ user: { id: leg.userId, tenantId: leg.T, role: "inventory" } } as any);

    const prod = await Product.create({
      tenantId: leg.T,
      header: { name: "Legacy Bolt" },
      tab_general_information: { type: "consu", standard_price: 50 },
      createdBy: leg.userId,
    });
    const cust = await Customer.create({
      tenantId: leg.T,
      header: { name: "Retail Buyer", displayName: "Retail Buyer" },
      createdBy: leg.userId,
    });

    const reg08Res = await legacyTransferPOST(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { operationType: "incoming", partnerId: String(cust._id) },
          operations_tab: [{ productId: String(prod._id), demand: 5, done: 5 }],
        }),
      }) as any,
    );
    expect(reg08Res.status).toBe(422);

    const legOut = await legacyTransferPOST(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { operationType: "outgoing" },
          operations_tab: [{ productId: String(prod._id), demand: 5, done: 5 }],
        }),
      }) as any,
    );
    expect(legOut.status).toBe(201);
    const legOutId = (await legOut.json()).transfer._id;
    const reg05Res = await legacyTransferPATCH(
      makeRequest(`http://localhost/api/inventory/operations/transfers/${legOutId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "pending_approval" }),
      }) as any,
      { params: Promise.resolve({ id: String(legOutId) }) },
    );
    expect(reg05Res.status).toBe(422);

    // 2. Kernel-enabled tenant IM5 translates legacy /transfers calls & posts cross-branch transfer journal
    const kern = await setupInventoryTenant("im5", { kernelEnabled: true });
    vi.mocked(auth).mockResolvedValue({ user: { id: kern.userId, tenantId: kern.T, role: "inventory" } } as any);

    const prodK = await Product.create({
      tenantId: kern.T,
      header: { name: "Kernel Lens" },
      tab_general_information: { type: "consu", standard_price: 200 },
      createdBy: kern.userId,
    });

    const kCreate = await legacyTransferPOST(
      makeRequest("http://localhost/api/inventory/operations/transfers", {
        method: "POST",
        body: JSON.stringify({
          header: { operationType: "incoming" },
          operations_tab: [{ productId: String(prodK._id), demand: 10, done: 10 }],
        }),
      }) as any,
    );
    expect(kCreate.status).toBe(201);
    const ktId = (await kCreate.json()).transfer._id;
    const kPost = await legacyTransferPATCH(
      makeRequest(`http://localhost/api/inventory/operations/transfers/${ktId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "posted" }),
      }) as any,
      { params: Promise.resolve({ id: String(ktId) }) },
    );
    expect(kPost.status).toBe(200);
    expect((await kPost.json()).transfer.state).toBe("done");
    expect(await ValuationLayer.countDocuments({ tenantId: kern.T })).toBe(1);

    // Cross-branch internal transfer posts `inventory.transfer.validated` without error (H-10 dim split)
    const locA = await Location.findOne({ tenantId: kern.T, kind: "internal" }).lean<any>();
    const locB = await Location.create({
      tenantId: kern.T,
      warehouseId: kern.warehouseId,
      code: "BR-KA",
      name: "Bengaluru Stock",
      kind: "internal",
      branchId: "KA",
    });
    const { doc: brXfr } = await createDocument({
      tenantId: kern.T,
      docType: "inventory.transfer",
      actor: kern.actor,
      data: {
        operation: "internal",
        warehouseId: String(kern.warehouseId),
        scheduledAt: new Date("2025-11-01T10:00:00Z"),
        lines: [{
          itemId: String(prodK._id),
          qtyDemand: 4,
          qtyDone: 4,
          fromLocationId: String(locA._id),
          toLocationId: String(locB._id),
        }],
      },
    });
    const brDone = await transition({
      tenantId: kern.T,
      docType: "inventory.transfer",
      docId: String(brXfr._id),
      action: "validate",
      actor: kern.actor,
      idempotencyKey: `br-${brXfr._id}`,
    });
    expect(brDone.doc.journalEntryId).toBeTruthy();
    const extK = await checkExtendedInvariants(kern.T);
    expect(extK.inv8.ok).toBe(true);
  }, 60_000);

  it("COR-10: a contact the company orders from is a receipt partner; a Sales-only customer is not", async () => {
    const { T, userId } = await setupInventoryTenant("po-partner", { kernelEnabled: true });
    const contact = (name: string) => Customer.create({ tenantId: T, header: { name, displayName: name }, createdBy: userId });
    const supplier = await contact("Steel Supplier"), buyer = await contact("Retail Buyer");
    await PurchaseOrder.collection.insertOne({ tenantId: T, name: "PO-1", partnerId: supplier._id } as any);
    await expect(assertValidReceiptPartner(T, "receipt", String(supplier._id))).resolves.toBeUndefined();
    await expect(assertValidReceiptPartner(T, "receipt", String(buyer._id))).rejects.toThrow(/never a Sales customer/);
  });

  it("Stock Tracking, dashboard and guards read the new engine's stock, and a manual count posts to the ledger", async () => {
    const { T, userId, actor } = await setupInventoryTenant("tracking", { kernelEnabled: true });
    vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "inventory" } } as any);
    const prod = await Product.create({ tenantId: T, header: { name: "Rod" }, tab_general_information: { type: "consu", standard_price: 80 }, createdBy: userId });
    const id = String(prod._id);
    const { doc } = await createDocument({ tenantId: T, docType: "inventory.transfer", actor, data: { operation: "receipt", lines: [{ itemId: id, qtyDemand: 10, qtyDone: 10, unitCostMinor: 10000 }] } });
    await transition({ tenantId: T, docType: "inventory.transfer", docId: String(doc._id), action: "validate", actor, idempotencyKey: `t-${doc._id}` });
    const seen = async () => {
      const j = await (await stockGET(new Request("http://localhost/api/inventory/stock"))).json();
      const row = j.catalogItems.find((r: any) => r.productId === id);
      return { qty: j.stock[id], rowQty: row.quantity, value: row.totalValue, guard: await getOnHandQuantity(T, id), dashboard: (await inventoryMetrics(T)).totalValue };
    };
    const count = (quantity: number) =>
      stockPOST(new Request("http://localhost/api/inventory/stock", { method: "POST", body: JSON.stringify({ productId: id, quantity, type: "adjustment", notes: "shelf check" }) }));

    expect(await seen()).toEqual({ qty: 10, rowQty: 10, value: 1000, guard: 10, dashboard: 1000 });
    expect((await count(-3)).status).toBe(201);
    expect(await seen()).toEqual({ qty: 7, rowQty: 7, value: 700, guard: 7, dashboard: 700 });
    expect((await count(2)).status).toBe(201); // found stock comes in at the average cost, 100, not the standard 80
    expect(await seen()).toEqual({ qty: 9, rowQty: 9, value: 900, guard: 9, dashboard: 900 });
    expect((await count(-20)).status).toBe(400);
    expect((await checkExtendedInvariants(T)).inv8.ok).toBe(true);

    const move = await stockMovePOST(makeRequest("http://localhost/api/inventory/stock-moves", { method: "POST", body: JSON.stringify({ moveType: "incoming", lines: [{ productId: id, demand: 1 }] }) }) as any);
    expect(move.status).toBe(422);
  }, 60_000);
});

