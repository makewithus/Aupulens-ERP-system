import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import Customer from "@/models/sales/Customer";
import ItemMaster from "@/models/shared/ItemMaster";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import SupplierScore from "@/models/purchase/SupplierScore";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { seedPackAccountRoles, setRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, patchDocument, transition } from "@/lib/kernel";
import { normalizePurchaseOrderLinesAndTotals } from "@/lib/purchase/poEngine";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

let connectDB: typeof import("@/lib/db").default;
let auth: typeof import("@/auth").auth;
let poMatchGET: typeof import("@/app/api/v2/purchase/orders/[id]/match/route").GET;
let billApprovePOST: typeof import("@/app/api/v2/purchase/bills/[id]/approve/route").POST;

describe("PRC-01 pure normalization", () => {
  it("normalizes order lines & integer paise totals with tolerance defaults", () => {
    const { normalized, totals } = normalizePurchaseOrderLinesAndTotals([
      { name: "Steel Blank", qtyOrdered: 100, unitPriceMinor: 300_00, gstRate: 18 },
    ]);
    expect(totals.taxableMinor).toBe(3_000_000);
    expect(totals.taxMinor).toBe(540_000);
    expect(totals.totalMinor).toBe(3_540_000);
    expect(normalized[0].tolerance).toEqual({ qtyPct: 0, pricePct: 2 });
  });
});

describe.skipIf(!runDb)("Stage 7 Wave 1 Batch 7C — PRC-01..04 (27183)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    ({ default: connectDB } = await import("@/lib/db"));
    await import("@/lib/dbModels");
    ({ auth } = await import("@/auth"));
    ({ GET: poMatchGET } = await import("@/app/api/v2/purchase/orders/[id]/match/route"));
    ({ POST: billApprovePOST } = await import("@/app/api/v2/purchase/bills/[id]/approve/route"));
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function setupProcurementTenant(suffix: string) {
    const T = `t-prc-${suffix}-${newOid().toString()}`;
    const aliceId = String(newOid());
    const bobId = String(newOid());

    await Organization.create({
      name: `ProcCo ${suffix}`,
      subdomain: T,
      ownerUserId: aliceId,
      settings: {
        country: "IN",
        timezone: "Asia/Kolkata",
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { inventory: { enabled: true }, procurement: { enabled: true } },
      },
    });

    await applyStartingChart({
      tenantId: T,
      createdBy: aliceId,
      rows: inStartingChart(["manufacturing"]),
    });
    await seedPackAccountRoles(T, { userId: aliceId });

    const invAcc = await Account.findOne({ tenantId: T, accountClass: "inventory" }).lean<any>();
    const cogsAcc = await Account.findOne({ tenantId: T, accountClass: "material_cost" }).lean<any>();
    const grniAcc = await Account.findOne({ tenantId: T, accountClass: "accrued_expense" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    const apAcc = await Account.findOne({ tenantId: T, accountClass: "trade_payable" }).lean<any>();

    await setRoleAccount(T, "inventory", String(invAcc._id), { userId: aliceId });
    await setRoleAccount(T, "cogs", String(cogsAcc._id), { userId: aliceId });
    await setRoleAccount(T, "grni", String(grniAcc._id), { userId: aliceId });
    await setRoleAccount(T, "ap_control", String(apAcc._id), { userId: aliceId });

    const { warehouseId, byKind } = await ensureDefaultLocations(T, undefined, aliceId);
    const alice = { kind: "user" as const, id: aliceId, role: "procurement", name: "Alice Buyer" };
    const bob = { kind: "user" as const, id: bobId, role: "admin", name: "Bob Approver" };
    return { T, alice, bob, aliceId, bobId, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc, apAcc };
  }

  async function glNetMinor(tenantId: string, accountId: unknown): Promise<number> {
    const agg = await LedgerBalance.aggregate<{ net: number }>([
      { $match: { tenantId, accountId: new mongoose.Types.ObjectId(String(accountId)) } },
      { $group: { _id: null, net: { $sum: "$netMinor" } } },
    ]);
    return Math.round(Number(agg[0]?.net ?? 0));
  }

  it("PRC-01..04 (GT-PRC-1): Requisition -> RFQ -> PO -> Receipt (GRNI) -> 3-way matched Bill @ ₹305 clears GRNI to 0, keeps INV-GL exact, blocks duplicate bill", async () => {
    const { T, alice, bob, bobId, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc, apAcc } =
      await setupProcurementTenant("gtprc1");

    const supplier = await Vendor.create({
      tenantId: T,
      name: "Deccan Steel Supplies",
      category: "raw_materials",
      state: "Karnataka",
      createdBy: newOid(),
    });
    const backupSupplier = await Vendor.create({
      tenantId: T,
      name: "Apex Alloys",
      category: "raw_materials",
      state: "Karnataka",
      createdBy: newOid(),
    });
    const salesCustomer = await Customer.create({
      tenantId: T,
      header: { name: "Retail Customer Only", displayName: "Retail Customer Only" },
      createdBy: newOid(),
    });

    const sb10 = await ItemMaster.create({
      tenantId: T,
      code: "SB-10",
      name: "Optical Blank SB-10",
      nameNorm: "optical blank sb 10",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "9001",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    // Reject Sales-only customer as PO supplier
    await expect(
      createDocument({
        tenantId: T,
        docType: "purchase.order",
        actor: alice,
        data: { partnerId: String(salesCustomer._id), orderLines: [{ productId: sb10._id, name: "SB-10", productQty: 10, priceUnit: 300 }] },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // 1. Requisition (submit -> SoD check -> Bob approves)
    const { doc: reqDoc } = await createDocument({
      tenantId: T,
      docType: "purchase.requisition",
      actor: alice,
      data: {
        source: "reorder",
        lines: [{ itemId: sb10._id, description: "Optical Blank SB-10", qty: 100, uom: "PCS", estUnitPriceMinor: 300_00 }],
      },
    });
    await transition({ tenantId: T, docType: "purchase.requisition", docId: String(reqDoc._id), action: "submit", actor: alice, idempotencyKey: "req-sub" });
    await expect(
      transition({ tenantId: T, docType: "purchase.requisition", docId: String(reqDoc._id), action: "approve", actor: alice, idempotencyKey: "req-self-app" }),
    ).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    await transition({ tenantId: T, docType: "purchase.requisition", docId: String(reqDoc._id), action: "approve", actor: bob, idempotencyKey: "req-app" });

    // 2. RFQ -> record 2 vendor quotes -> award Deccan Steel at ₹300 -> creates PO in draft
    const reqLineId = (reqDoc as any).lines[0]._id;
    const { doc: rfqDoc } = await createDocument({
      tenantId: T,
      docType: "purchase.rfq",
      actor: alice,
      data: {
        requisitionIds: [reqDoc._id],
        invitedPartyIds: [supplier._id, backupSupplier._id],
        lines: [{ itemId: sb10._id, description: "Optical Blank SB-10", qty: 100, uom: "PCS", requisitionLineId: reqLineId }],
      },
    });
    const rfqLineId = (rfqDoc as any).lines[0]._id;
    await transition({ tenantId: T, docType: "purchase.rfq", docId: String(rfqDoc._id), action: "send", actor: alice, idempotencyKey: "rfq-send" });
    await transition({
      tenantId: T,
      docType: "purchase.rfq",
      docId: String(rfqDoc._id),
      action: "record_reply",
      actor: alice,
      payload: { partyId: String(supplier._id), lines: [{ lineRef: rfqLineId, unitPriceMinor: 300_00, leadTimeDays: 5 }], terms: "Net 30" },
      idempotencyKey: "rfq-r1",
    });
    await transition({
      tenantId: T,
      docType: "purchase.rfq",
      docId: String(rfqDoc._id),
      action: "record_reply",
      actor: alice,
      payload: { partyId: String(backupSupplier._id), lines: [{ lineRef: rfqLineId, unitPriceMinor: 320_00, leadTimeDays: 7 }] },
      idempotencyKey: "rfq-r2",
    });
    const awarded = await transition({
      tenantId: T,
      docType: "purchase.rfq",
      docId: String(rfqDoc._id),
      action: "award",
      actor: alice,
      payload: { partyId: String(supplier._id), gstRate: 18, placeOfSupply: "Karnataka", shipToWarehouseId: warehouseId, reason: "Lowest landed rate & 5d lead time" },
      idempotencyKey: "rfq-award",
    });

    const poId = String((awarded.doc as any).poId);
    let po = await PurchaseOrder.findById(poId).lean<any>();
    expect(po.totals.totalMinor).toBe(3_540_000); // ₹35,400

    // Protected running quantities cannot be overwritten via PATCH
    const patchedPo = await patchDocument({
      tenantId: T,
      docType: "purchase.order",
      docId: poId,
      patch: { orderLines: [{ ...po.orderLines[0], receivedQty: 99, billedQty: 99 }] },
      actor: alice,
    });
    expect((patchedPo.doc as any).orderLines[0].receivedQty).toBe(0);

    // Approve (records ₹35,400 commitment) & Send PO
    await transition({ tenantId: T, docType: "purchase.order", docId: poId, action: "submit", actor: alice, idempotencyKey: "po-sub" });
    const appPo = await transition({ tenantId: T, docType: "purchase.order", docId: poId, action: "approve", actor: bob, idempotencyKey: "po-app" });
    expect((appPo.doc as any).commitmentMinor).toBe(3_540_000);
    await transition({ tenantId: T, docType: "purchase.order", docId: poId, action: "send", actor: alice, idempotencyKey: "po-send" });

    // 3. Receive 100 SB-10 linked to PO -> Dr Inventory 30,000 / Cr GRNI 30,000 & PO receivedQty = 100
    const { doc: rcpt } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor: alice,
      data: {
        operation: "receipt",
        partyId: supplier._id,
        warehouseId,
        source: { type: "purchase.order", id: po._id, number: po.name },
        scheduledAt: new Date("2025-10-05T10:00:00Z"),
        lines: [
          {
            itemId: sb10._id,
            sourceLineId: po.orderLines[0]._id,
            qtyDemand: 100,
            qtyDone: 100,
            fromLocationId: byKind.supplier._id,
            toLocationId: byKind.internal._id,
            unitCostMinor: 300_00,
          },
        ],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(rcpt._id),
      action: "validate",
      actor: alice,
      idempotencyKey: `val-rcpt-${rcpt._id}`,
      payload: { doneAt: "2025-10-05T10:00:00Z" },
    });

    po = await PurchaseOrder.findById(poId).lean<any>();
    expect(po.status).toBe("received");
    expect(po.orderLines[0].receivedQty).toBe(100);
    expect(await glNetMinor(T, grniAcc._id)).toBe(-3_000_000); // Cr GRNI 30,000
    expect(await glNetMinor(T, invAcc._id)).toBe(3_000_000); // Dr Inventory 30,000
    expect(await SupplierScore.findOne({ tenantId: T, partyId: supplier._id }).lean()).toMatchObject({ totalPos: 1, otifPct: 100 });

    // 4. Approve Bill 100 @ ₹305 (1.67% <= 2% tol) + 18% intra-state GST = 35,990
    const bill1 = await Invoice.create({
      tenantId: T,
      name: "BILL/2025/DEC-1",
      partnerId: supplier._id,
      vendorId: supplier._id,
      purchaseOrderId: po._id,
      poReference: po.name,
      invoiceDate: new Date("2025-10-06"),
      dueDate: new Date("2025-11-05"),
      moveType: "in_invoice",
      currencyId: "INR",
      gstInputEligible: true,
      supplierState: "Karnataka",
      placeOfSupply: "Karnataka",
      invoiceLines: [
        { productId: sb10._id, name: "Optical Blank SB-10", quantity: 100, priceUnit: 305, priceSubtotal: 30500, taxIds: [], taxRate: 18 },
      ],
      amountUntaxed: 30500,
      amountTax: 5490,
      amountTotal: 35990,
    });

    vi.mocked(auth).mockResolvedValue({ user: { id: bobId, tenantId: T, role: "admin" } } as any);

    const appRes = await billApprovePOST(
      makeRequest(`http://localhost/api/v2/purchase/bills/${String(bill1._id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2025-10-06" }),
      }) as any,
      { params: Promise.resolve({ id: String(bill1._id) }) },
    );
    expect(appRes.status).toBe(200);
    const appBody = await appRes.json();
    expect(appBody.match.matched).toBe(true);

    // GRNI cleared to EXACT 0, Inventory rose to 30,500 (GL === ValuationLayer!), AP credited 35,990
    expect(await glNetMinor(T, grniAcc._id)).toBe(0);
    expect(await glNetMinor(T, invAcc._id)).toBe(3_050_000);
    expect(await glNetMinor(T, apAcc._id)).toBe(-3_599_000);
    const ext = await checkExtendedInvariants(T);
    expect(ext.inv8.ok).toBe(true);
    expect(ext.inv8.diffMinor).toBe(0);

    // Match snapshot reflects billed = 100, remainingToBill = 0
    const matchSnap = await (await poMatchGET(
      makeRequest(`http://localhost/api/v2/purchase/orders/${poId}/match`) as any,
      { params: Promise.resolve({ id: poId }) },
    )).json();
    expect(matchSnap.match.status).toBe("billed");
    expect(matchSnap.match.lines[0].remainingToBill).toBe(0);

    // 5. Duplicate bill for same 100 fails 422 QTY_EXCEEDS_RECEIVED with 0 new journal entries & buyer attention alert
    const jeCountBeforeDup = await JournalEntry.countDocuments({ tenantId: T });
    const dupBill = await Invoice.create({
      tenantId: T,
      name: "BILL/2025/DEC-DUP",
      partnerId: supplier._id,
      vendorId: supplier._id,
      purchaseOrderId: po._id,
      invoiceDate: new Date("2025-10-07"),
      dueDate: new Date("2025-11-06"),
      moveType: "in_invoice",
      currencyId: "INR",
      gstInputEligible: true,
      invoiceLines: [{ productId: sb10._id, name: "Optical Blank SB-10", quantity: 100, priceUnit: 300, priceSubtotal: 30000, taxIds: [], taxRate: 18 }],
      amountUntaxed: 30000,
      amountTax: 5400,
      amountTotal: 35400,
    });
    const dupRes = await billApprovePOST(
      makeRequest(`http://localhost/api/v2/purchase/bills/${String(dupBill._id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }) as any,
      { params: Promise.resolve({ id: String(dupBill._id) }) },
    );
    expect(dupRes.status).toBe(422);
    expect((await dupRes.json()).code).toBe("THREE_WAY_MATCH_HOLD");
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(jeCountBeforeDup);
    expect(await AiAttentionItem.countDocuments({ tenantId: T, module: "procurement" })).toBeGreaterThanOrEqual(1);
  });

  it("§67.16.3 GT-PUR-P02 & favorable price variance: splits variance pro-rata between on-hand ValuationLayers and Cost of Materials", async () => {
    const { T, alice, bob, bobId, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc } =
      await setupProcurementTenant("gtpurp02");

    const supplier = await Vendor.create({
      tenantId: T,
      name: "Lens Works",
      category: "materials",
      state: "Karnataka",
      createdBy: newOid(),
    });
    const item = await ItemMaster.create({
      tenantId: T,
      code: "LW-200",
      name: "Glass Disc 200",
      nameNorm: "glass disc 200",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "7015",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    const { doc: po } = await createDocument({
      tenantId: T,
      docType: "purchase.order",
      actor: alice,
      data: {
        partnerId: supplier._id,
        placeOfSupply: "Karnataka",
        orderLines: [{ productId: item._id, name: "Glass Disc 200", qtyOrdered: 100, unitPriceMinor: 200_00, gstRate: 18, tolerance: { qtyPct: 0, pricePct: 10 } }],
      },
    });
    await transition({ tenantId: T, docType: "purchase.order", docId: String(po._id), action: "submit", actor: alice, idempotencyKey: "p2-sub" });
    await transition({ tenantId: T, docType: "purchase.order", docId: String(po._id), action: "approve", actor: bob, idempotencyKey: "p2-app" });

    // Receive 100 @ ₹200 -> Dr Inv 20,000 / Cr GRNI 20,000
    const { doc: rcpt } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor: alice,
      data: {
        operation: "receipt",
        partyId: supplier._id,
        warehouseId,
        source: { type: "purchase.order", id: po._id, number: (po as any).name },
        scheduledAt: new Date("2025-10-01T10:00:00Z"),
        lines: [{ itemId: item._id, qtyDemand: 100, qtyDone: 100, fromLocationId: byKind.supplier._id, toLocationId: byKind.internal._id, unitCostMinor: 200_00 }],
      },
    });
    await transition({ tenantId: T, docType: "inventory.transfer", docId: String(rcpt._id), action: "validate", actor: alice, idempotencyKey: "p2-val-r", payload: { doneAt: "2025-10-01T10:00:00Z" } });

    // Issue 40 units -> 60 remain on hand (₹12,000), Cost of materials debited ₹8,000
    const { doc: del } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor: alice,
      data: {
        operation: "delivery",
        warehouseId,
        scheduledAt: new Date("2025-10-02T10:00:00Z"),
        lines: [{ itemId: item._id, qtyDemand: 40, qtyDone: 40, fromLocationId: byKind.internal._id, toLocationId: byKind.customer._id }],
      },
    });
    await transition({ tenantId: T, docType: "inventory.transfer", docId: String(del._id), action: "validate", actor: alice, idempotencyKey: "p2-val-d", payload: { doneAt: "2025-10-02T10:00:00Z" } });

    // Bill 100 @ ₹210 (₹1,000 total variance -> ₹600 on 60 remaining + ₹400 on 40 consumed!)
    const bill = await Invoice.create({
      tenantId: T,
      name: "BILL/2025/P02",
      partnerId: supplier._id,
      vendorId: supplier._id,
      purchaseOrderId: po._id,
      invoiceDate: new Date("2025-10-03"),
      dueDate: new Date("2025-11-02"),
      moveType: "in_invoice",
      currencyId: "INR",
      gstInputEligible: true,
      supplierState: "Karnataka",
      placeOfSupply: "Karnataka",
      invoiceLines: [{ productId: item._id, name: "Glass Disc 200", quantity: 100, priceUnit: 210, priceSubtotal: 21000, taxIds: [], taxRate: 18 }],
      amountUntaxed: 21000,
      amountTax: 3780,
      amountTotal: 24780,
    });

    vi.mocked(auth).mockResolvedValue({ user: { id: bobId, tenantId: T, role: "admin" } } as any);
    const res = await billApprovePOST(
      makeRequest(`http://localhost/api/v2/purchase/bills/${String(bill._id)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: "2025-10-03" }),
      }) as any,
      { params: Promise.resolve({ id: String(bill._id) }) },
    );
    expect(res.status).toBe(200);

    expect(await glNetMinor(T, grniAcc._id)).toBe(0);
    expect(await glNetMinor(T, invAcc._id)).toBe(1_260_000); // 12,000 + 600 = ₹12,600
    expect(await glNetMinor(T, cogsAcc._id)).toBe(840_000); // 8,000 + 400 = ₹8,400
    const layer = await ValuationLayer.findOne({ tenantId: T, itemId: item._id }).lean<any>();
    expect(layer.valueRemainingMinor).toBe(1_260_000);
    const ext = await checkExtendedInvariants(T);
    expect(ext.inv8.ok).toBe(true);
    expect(ext.inv8.diffMinor).toBe(0);
  });
});

