import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import Batch from "@/models/inventory/Batch";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import StockTransfer from "@/models/inventory/StockTransfer";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import ItemMaster from "@/models/shared/ItemMaster";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import {
  detectCostSpikeOutlier,
  forecastHoltWinters,
  runDemandPlannerEval,
  runDemandPlannerForTenant,
} from "@/lib/inventory/demandPlanner";
import { splitMinorExact } from "@/lib/inventory/landedCost";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, transition } from "@/lib/kernel";
import { JOB_REGISTRY } from "@/lib/platform/scheduler/registry";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

let connectDB: typeof import("@/lib/db").default;
let auth: typeof import("@/auth").auth;
let attentionGET: typeof import("@/app/api/v2/attention/route").GET;
let proposalDecidePOST: typeof import("@/app/api/v2/proposals/[id]/decide/route").POST;
let landedCostsGET: typeof import("@/app/api/v2/inventory/landed-costs/route").GET;
let landedCostsPOST: typeof import("@/app/api/v2/inventory/landed-costs/route").POST;
let migrationGET: typeof import("@/app/api/v2/inventory/migration/route").GET;
let migrationPOST: typeof import("@/app/api/v2/inventory/migration/route").POST;
let quantsGET: typeof import("@/app/api/v2/inventory/quants/route").GET;
let valuationGET: typeof import("@/app/api/v2/inventory/valuation/route").GET;
let legacyTransferPATCH: typeof import("@/app/api/inventory/operations/transfers/[id]/route").PATCH;

describe("INV-07 & INV-09 pure math and offline eval benchmarks", () => {
  it("splitMinorExact preserves exact integer sum on prime totals and uneven weights", () => {
    const shares = splitMinorExact(99991, [17, 53, 31, 9]);
    expect(shares.reduce((s, v) => s + v, 0)).toBe(99991);
    expect(shares.every((v) => Number.isInteger(v) && v >= 0)).toBe(true);
  });

  it("INV-09 3-month held-out Holt-Winters eval benchmark passes well below WMAPE threshold", () => {
    const evalRes = runDemandPlannerEval();
    expect(evalRes.passed).toBe(true);
    expect(evalRes.wmape).toBeLessThan(0.15);

    const report = runMockedFinanceEvalSuites(["EVAL-demand-planner", "EVAL-inventory-valuer"]);
    expect(report["EVAL-demand-planner"]?.passed).toBe(true);
    expect(report["EVAL-inventory-valuer"]?.passed).toBe(true);
  });

  it("Holt-Winters handles cold-start and cost-spike detector flags >3 sigma outliers cleanly", () => {
    const cold = forecastHoltWinters([10, 12, 14, 16], 2);
    expect(cold).toHaveLength(2);
    expect(cold[0]).toBeGreaterThanOrEqual(16);

    expect(detectCostSpikeOutlier([10000, 10100, 9900, 10050], 14500).isSpike).toBe(true);
    expect(detectCostSpikeOutlier([10000, 10100, 9900, 10050], 10200).isSpike).toBe(false);
  });
});

describe.skipIf(!runDb)("Stage 7 Wave 1 Batch 7B — INV-07..10 (27183)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    ({ default: connectDB } = await import("@/lib/db"));
    await import("@/lib/dbModels");
    ({ auth } = await import("@/auth"));
    ({ GET: attentionGET } = await import("@/app/api/v2/attention/route"));
    ({ POST: proposalDecidePOST } = await import("@/app/api/v2/proposals/[id]/decide/route"));
    ({ GET: landedCostsGET, POST: landedCostsPOST } = await import("@/app/api/v2/inventory/landed-costs/route"));
    ({ GET: migrationGET, POST: migrationPOST } = await import("@/app/api/v2/inventory/migration/route"));
    ({ GET: quantsGET } = await import("@/app/api/v2/inventory/quants/route"));
    ({ GET: valuationGET } = await import("@/app/api/v2/inventory/valuation/route"));
    ({ PATCH: legacyTransferPATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route"));
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function setupTenant(suffix: string, opts: { kernelEnabled?: boolean } = {}) {
    const T = `t-inv7b-${suffix}-${newOid().toString()}`;
    const userId = String(newOid());
    await Organization.create({
      name: `Inv7B Co ${suffix}`,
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
    const actor = { kind: "user" as const, id: userId, role: "admin", name: "Inventory Admin" };
    return { T, userId, actor, warehouseId, byKind, invAcc, cogsAcc, grniAcc, invChangeAcc, revAcc };
  }

  it("INV-07: landed cost allocates across open layers (incl. partially depleted), updates quants & keeps INV-GL exact", async () => {
    const { T, userId, actor, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc } = await setupTenant("lc", { kernelEnabled: true });

    const vendor = await Vendor.create({
      tenantId: T,
      name: "Blue Dart Freight",
      category: "freight",
      gstin: "27ABCDE1234F1Z5",
      createdBy: newOid(),
    });

    const itemA = await ItemMaster.create({
      tenantId: T,
      code: "LC-A",
      name: "Lens Blank A",
      nameNorm: "lens blank a",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "9001",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });
    const itemB = await ItemMaster.create({
      tenantId: T,
      code: "LC-B",
      name: "Lens Blank B",
      nameNorm: "lens blank b",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "9001",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    // Receipt: 10 A @ ₹100 (₹1,000 = 100_000p) + 20 B @ ₹200 (₹4,000 = 400_000p)
    const { doc: rcpt } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor,
      data: {
        operation: "receipt",
        partyId: String(vendor._id),
        warehouseId: String(warehouseId),
        scheduledAt: new Date("2025-10-01T10:00:00Z"),
        lines: [
          {
            itemId: String(itemA._id),
            qtyDemand: 10,
            qtyDone: 10,
            fromLocationId: String(byKind.supplier._id),
            toLocationId: String(byKind.internal._id),
            unitCostMinor: 100_00,
          },
          {
            itemId: String(itemB._id),
            qtyDemand: 20,
            qtyDone: 20,
            fromLocationId: String(byKind.supplier._id),
            toLocationId: String(byKind.internal._id),
            unitCostMinor: 200_00,
          },
        ],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(rcpt._id),
      action: "validate",
      actor,
      idempotencyKey: `val-rcpt-${rcpt._id}`,
      payload: { doneAt: "2025-10-01T10:00:00Z" },
    });

    // Deliver 4 of A (open A becomes 6 @ 100 = 60_000p; B remains 20 @ 200 = 400_000p)
    const { doc: del } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor,
      data: {
        operation: "delivery",
        warehouseId: String(warehouseId),
        scheduledAt: new Date("2025-10-02T10:00:00Z"),
        lines: [
          {
            itemId: String(itemA._id),
            qtyDemand: 4,
            qtyDone: 4,
            fromLocationId: String(byKind.internal._id),
            toLocationId: String(byKind.customer._id),
          },
        ],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(del._id),
      action: "validate",
      actor,
      idempotencyKey: `val-del-${del._id}`,
      payload: { doneAt: "2025-10-02T10:00:00Z" },
    });

    // Posted vendor freight bill for ₹920 (92_000p) — proportional 60_000 : 400_000 = 3:20 split
    const freightBill = await Invoice.create({
      tenantId: T,
      name: "BILL/2025/001",
      partnerId: vendor._id,
      vendorId: vendor._id,
      invoiceDate: new Date("2025-10-03"),
      dueDate: new Date("2025-11-02"),
      state: DOCUMENT_STATUS.POSTED,
      moveType: "in_invoice",
      currencyId: "INR",
      amountUntaxed: 920,
      amountTax: 0,
      amountTotal: 920,
      invoiceLines: [
        {
          productId: itemA._id,
          name: "Import Freight",
          quantity: 1,
          priceUnit: 920,
          priceSubtotal: 920,
          taxIds: [],
          accountId: grniAcc._id,
        },
      ],
    });

    vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "admin" } } as any);

    const lcReq = makeRequest("http://localhost/api/v2/inventory/landed-costs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transferIds: [String(rcpt._id)],
        billId: String(freightBill._id),
        totalMinor: 920_00,
        method: "value",
        date: "2025-10-03T12:00:00Z",
        idempotencyKey: `lc-${rcpt._id}`,
      }),
    });
    const lcRes = await landedCostsPOST(lcReq as any);
    expect(lcRes.status).toBe(201);
    const lcBody = await lcRes.json();
    expect(lcBody.success).toBe(true);
    expect(lcBody.landedCost.allocations).toHaveLength(2);
    // Remaining value before LC: 60_000 (A) + 400_000 (B) = 460_000; 92_000 splits cleanly 12_000 (A) + 80_000 (B)
    const allocA = lcBody.landedCost.allocations.find((x: any) => String(x.itemId) === String(itemA._id));
    const allocB = lcBody.landedCost.allocations.find((x: any) => String(x.itemId) === String(itemB._id));
    expect(allocA.allocatedMinor).toBe(120_00);
    expect(allocB.allocatedMinor).toBe(800_00);

    // Idempotent replay returns 200 without duplicating allocation
    const replayRes = await landedCostsPOST(
      makeRequest("http://localhost/api/v2/inventory/landed-costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transferIds: [String(rcpt._id)],
          billId: String(freightBill._id),
          totalMinor: 920_00,
          method: "value",
          date: "2025-10-03T12:00:00Z",
          idempotencyKey: `lc-${rcpt._id}`,
        }),
      }) as any,
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).deduped).toBe(true);

    const listRes = await landedCostsGET(makeRequest("http://localhost/api/v2/inventory/landed-costs") as any);
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).landedCosts).toHaveLength(1);

    // INV-GL & valuation API must tie out to single paisa: 460_000 + 92_000 = 552_000p
    const valRes = await valuationGET(makeRequest("http://localhost/api/v2/inventory/valuation") as any);
    const valBody = await valRes.json();
    expect(valBody.valuationTotalMinor).toBe(5520_00);
    expect(valBody.glTotalMinor).toBe(5520_00);
    expect(valBody.tiesOut).toBe(true);

    const invariants = await checkExtendedInvariants(T);
    expect(invariants.inv8.ok).toBe(true);

    // Deliver remaining 6 pcs of A: COGS draws the updated 72_000p (₹720 = ₹120/pc!) cleanly
    const { doc: del2 } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor,
      data: {
        operation: "delivery",
        warehouseId: String(warehouseId),
        scheduledAt: new Date("2025-10-04T10:00:00Z"),
        lines: [
          {
            itemId: String(itemA._id),
            qtyDemand: 6,
            qtyDone: 6,
            fromLocationId: String(byKind.internal._id),
            toLocationId: String(byKind.customer._id),
          },
        ],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(del2._id),
      action: "validate",
      actor,
      idempotencyKey: `val-del2-${del2._id}`,
      payload: { doneAt: "2025-10-04T10:00:00Z" },
    });

    const valAfter = await (await valuationGET(makeRequest("http://localhost/api/v2/inventory/valuation") as any)).json();
    expect(valAfter.valuationTotalMinor).toBe(4800_00); // Only Item B (4,000 + 800 = 4,800) remains
    expect(valAfter.glTotalMinor).toBe(4800_00);
    expect(valAfter.tiesOut).toBe(true);
  });

  it("INV-09: demand-planner generates Holt-Winters reorder proposal (< ₹50k), valuer flags slow mover & 3-sigma spike, & approval executes kernel doc", async () => {
    const { T, userId, warehouseId, byKind, invAcc, cogsAcc, revAcc } = await setupTenant("planner", { kernelEnabled: true });

    expect(JOB_REGISTRY.some((j) => j.jobId === "inventory-demand-planner")).toBe(true);

    const itemReorder = await ItemMaster.create({
      tenantId: T,
      code: "FRAME-01",
      name: "Titanium Frame 01",
      nameNorm: "titanium frame 01",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      standardCostMinor: 500_00, // ₹500
      hsnSac: "9003",
      gstRate: 12,
      reorder: { min: 25, max: 60 },
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    // Seed 18 months of steady outbound moves (~20/mo) before Oct 2026
    const baseTransferId = newOid();
    const moveRows: any[] = [];
    for (let m = 17; m >= 0; m--) {
      const at = new Date(Date.UTC(2026, 9 - m, 15));
      moveRows.push({
        tenantId: T,
        transferId: baseTransferId,
        lineId: newOid(),
        itemId: itemReorder._id,
        warehouseId,
        fromLocationId: byKind.internal._id,
        toLocationId: byKind.customer._id,
        qty: 20 + (m % 3),
        unitCostMinor: 500_00,
        valueMinor: (20 + (m % 3)) * 500_00,
        at,
      });
    }
    // 4 inbound cost moves: 3 baseline ~ ₹500, latest spike ₹1,800 (> 3 sigma)
    for (let i = 0; i < 4; i++) {
      const uc = i < 3 ? 500_00 + (i - 1) * 5_00 : 1800_00;
      moveRows.push({
        tenantId: T,
        transferId: baseTransferId,
        lineId: newOid(),
        itemId: itemReorder._id,
        warehouseId,
        fromLocationId: byKind.supplier._id,
        toLocationId: byKind.internal._id,
        qty: 5,
        unitCostMinor: uc,
        valueMinor: 5 * uc,
        at: new Date(Date.UTC(2026, 9, 1 + i)),
      });
    }
    await StockLedgerMove.insertMany(moveRows);

    // Seed a slow mover item with an open layer > 180 days old and 0 outbound moves
    const slowItem = await ItemMaster.create({
      tenantId: T,
      code: "OLD-CASE",
      name: "Legacy Velvet Case",
      nameNorm: "legacy velvet case",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      standardCostMinor: 100_00,
      hsnSac: "4202",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });
    await ValuationLayer.create({
      tenantId: T,
      itemId: slowItem._id,
      warehouseId,
      locationId: byKind.internal._id,
      moveId: newOid(),
      qtyIn: 10,
      qtyRemaining: 10,
      unitCostMinor: 100_00,
      valueRemainingMinor: 1000_00,
      at: new Date("2025-12-01T00:00:00Z"),
    });

    const summary = await runDemandPlannerForTenant(T, { now: new Date("2026-10-16T00:00:00Z") });
    expect(summary.proposalsCreated).toBe(1);
    expect(summary.forecasts[0]?.itemCode).toBe("FRAME-01");
    expect(summary.forecasts[0]?.coldStart).toBe(false);
    expect(summary.forecasts[0]?.suggestedReorderQty).toBe(60); // 0 available vs max 60
    expect(summary.forecasts[0]?.estimatedMinor).toBe(60 * 500_00); // ₹30,000 (< ₹50,000)
    expect(summary.valuerFlags.slowMoversFlagged).toBe(1);
    expect(summary.valuerFlags.costSpikesFlagged).toBe(1);

    // Inbox route returns open items & approves the reorder proposal cleanly
    vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "admin" } } as any);
    const inboxRes = await attentionGET(makeRequest("http://localhost/api/v2/attention?module=inventory&state=open") as any);
    expect(inboxRes.status).toBe(200);
    const inboxItems = (await inboxRes.json()).items;
    expect(inboxItems.length).toBeGreaterThanOrEqual(1);

    const plannerItem = inboxItems.find((a: any) => a.workflowId === "demand-planner");
    expect(plannerItem?.proposalId).toBeTruthy();

    const decideRes = await proposalDecidePOST(
      makeRequest(`http://localhost/api/v2/proposals/${plannerItem.proposalId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }) as any,
      { params: Promise.resolve({ id: String(plannerItem.proposalId) }) },
    );
    expect(decideRes.status).toBe(200);

    // Approving executed the kernel `inventory.transfer` creation
    const createdTransfers = await InventoryTransfer.find({ tenantId: T }).lean();
    expect(createdTransfers).toHaveLength(1);
    expect(createdTransfers[0].operation).toBe("receipt");
    expect(createdTransfers[0].lines[0].qtyDemand).toBe(60);

    const valuerCount = await AiAttentionItem.countDocuments({ tenantId: T, workflowId: "inventory-valuer" });
    expect(valuerCount).toBe(2);
  });

  it("INV-10: IM1..IM5 dry-run non-mutating, idempotent apply, Batch lot link (IM4), legacy read-only (IM3), IM5 flag & INV-GL tie", async () => {
    const { T, userId, invAcc, cogsAcc, invChangeAcc } = await setupTenant("mig", { kernelEnabled: false });

    const wh = await Warehouse.findOne({ tenantId: T }).lean<any>();
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Rimless Screw Pack" },
      tab_general_information: { type: "consu", default_code: "SCR-99", uom: "PCS", standard_price: 250 },
      createdBy: newOid(),
    });
    const master = await ItemMaster.create({
      tenantId: T,
      code: "SCR-99",
      name: "Rimless Screw Pack",
      nameNorm: "rimless screw pack",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      standardCostMinor: 250_00, // ₹250
      hsnSac: "7318",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: cogsAcc._id, price_variance: cogsAcc._id },
      legacyRefs: { productIds: [String(prod._id)], inventoryItemIds: [], mfgItemIds: [] },
      status: "active",
    });

    // Legacy Stock rows: +20 in, -5 out, -15 reserved (ignored!) -> net on-hand = 15
    await Stock.insertMany([
      { tenantId: T, product: prod._id, quantity: 20, type: "in", reference: "OLD-GRN-1", warehouse: wh.name },
      { tenantId: T, product: prod._id, quantity: 5, type: "out", reference: "OLD-DEL-1", warehouse: wh.name },
      { tenantId: T, product: prod._id, quantity: 15, type: "out", isReserved: true, reference: "OLD-RES-1", warehouse: wh.name },
    ]);
    const legacyTransfer = await StockTransfer.create({
      tenantId: T,
      header: { name: "WH/IN/OLD-01", operationType: "incoming", scheduledDate: new Date("2025-09-01") },
      operations_tab: [{ productId: prod._id, demand: 20, done: 20 }],
      status: DOCUMENT_STATUS.POSTED,
    });
    const batch = await Batch.create({
      tenantId: T,
      batchNumber: "B-SCR-001",
      lotNumber: "LOT-SCR-001",
      itemCode: "SCR-99",
      itemName: "Rimless Screw Pack",
      quantity: 15,
      manufactureDate: new Date("2025-08-01"),
      warehouse: wh.name,
      createdBy: newOid(),
    });

    vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role: "admin" } } as any);

    // 1) Dry run writes zero kernel rows and keeps flag off
    const dryRes = await migrationGET(
      makeRequest(`http://localhost/api/v2/inventory/migration?openingOffsetAccountId=${String(invChangeAcc._id)}`) as any,
    );
    expect(dryRes.status).toBe(200);
    const dryReport = (await dryRes.json()).report;
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.steps.im2_itemsWithPositiveStock).toBe(1);
    expect(dryReport.steps.im2_totalOpeningValueMinor).toBe(15 * 250_00);
    expect(dryReport.steps.im4_batchesLinked).toBe(1);
    expect(dryReport.steps.im5_kernelEnabled).toBe(false);
    expect(await ValuationLayer.countDocuments({ tenantId: T })).toBe(0);

    // 2) Apply IM1..IM5
    const applyRes = await migrationPOST(
      makeRequest("http://localhost/api/v2/inventory/migration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apply: true,
          cutOverDate: "2025-10-01T00:00:00Z",
          openingOffsetAccountId: String(invChangeAcc._id),
        }),
      }) as any,
    );
    expect(applyRes.status).toBe(200);
    const applyReport = (await applyRes.json()).report;
    expect(applyReport.dryRun).toBe(false);
    expect(applyReport.steps.im1_locationsCreatedOrVerified).toBeGreaterThanOrEqual(8);
    expect(applyReport.steps.im2_totalOpeningValueMinor).toBe(3750_00);
    expect(applyReport.steps.im3_legacyTransfersMarked).toBe(1);
    expect(applyReport.steps.im4_batchesLinked).toBe(1);
    expect(applyReport.steps.im5_kernelEnabled).toBe(true);
    expect(applyReport.invGlCheck.ok).toBe(true);
    expect(applyReport.invGlCheck.stockGlMinor).toBe(3750_00);
    expect(applyReport.invGlCheck.layerSumMinor).toBe(3750_00);

    // Lot link verified on opening stock_move and stock_quant (IM4)
    const quant = await StockQuant.findOne({ tenantId: T, itemId: master._id }).lean<any>();
    expect(quant.onHand).toBe(15);
    expect(String(quant.lotId)).toBe(String(batch._id));
    const mv = await StockLedgerMove.findOne({ tenantId: T, itemId: master._id }).lean<any>();
    expect(String(mv.lotId)).toBe(String(batch._id));

    // Legacy transfer stays read-only (IM3)
    const blockLegacyRes = await legacyTransferPATCH(
      makeRequest(`http://localhost/api/inventory/operations/transfers/${String(legacyTransfer._id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: DOCUMENT_STATUS.CANCELLED }),
      }) as any,
      { params: Promise.resolve({ id: String(legacyTransfer._id) }) },
    );
    expect(blockLegacyRes.status).toBe(409);

    // Idempotent second apply never doubles opening balances
    const secondRes = await migrationPOST(
      makeRequest("http://localhost/api/v2/inventory/migration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apply: true, openingOffsetAccountId: String(invChangeAcc._id) }),
      }) as any,
    );
    expect(secondRes.status).toBe(200);
    const secondReport = (await secondRes.json()).report;
    expect(secondReport.alreadyMigrated).toBe(true);
    expect(await StockQuant.findOne({ tenantId: T, itemId: master._id }).lean<any>()).toMatchObject({ onHand: 15 });

    // INV-08 banner telemetry endpoint reports kernelEnabled = true
    const qRes = await quantsGET(makeRequest("http://localhost/api/v2/inventory/quants") as any);
    expect((await qRes.json()).kernelEnabled).toBe(true);
  });
});

