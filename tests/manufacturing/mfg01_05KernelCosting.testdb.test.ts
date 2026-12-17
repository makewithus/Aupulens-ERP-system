import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Bom from "@/models/manufacturing/Bom";
import Inspection from "@/models/manufacturing/Inspection";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import OperationReport from "@/models/manufacturing/OperationReport";
import Routing from "@/models/manufacturing/Routing";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { upsertItem } from "@/lib/masters/itemService";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { createDocument, transition } from "@/lib/kernel";
import { POST as postWorkCentre } from "@/app/api/v2/manufacturing/work-centres/route";
import { POST as postRouting } from "@/app/api/v2/manufacturing/routings/route";
import { POST as postBom } from "@/app/api/v2/manufacturing/boms/route";
import { POST as postIssue } from "@/app/api/v2/manufacturing/orders/[id]/issue/route";
import { POST as postReportOp } from "@/app/api/v2/manufacturing/orders/[id]/report-operation/route";
import { POST as postComplete } from "@/app/api/v2/manufacturing/orders/[id]/complete/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("Stage 7 MFG-01..05: BOM cycles, Routings/WorkCentres, WIP costing GT-MFG-1, QC & GL tie", () => {
  const T = "tenant-mfg01-05";
  const adminId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      Location.init(),
      StockLedgerMove.init(),
      StockQuant.init(),
      ValuationLayer.init(),
      InventoryTransfer.init(),
      Bom.init(),
      Inspection.init(),
      ManufacturingOrder.init(),
      OperationReport.init(),
      Routing.init(),
      WorkCentre.init(),
      ItemMaster.init(),
      Party.init(),
      PartyRole.init(),
    ]);

    await Organization.create({
      name: "Mfg Precision Co",
      subdomain: T,
      ownerUserId: adminId,
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { inventory: { enabled: true }, manufacturing: { enabled: true } },
      },
    });
    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: inStartingChart(["manufacturing"]) });
    await ensureDefaultPostingRules();
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("MFG-01..05: GT-MFG-1 actual WIP costing (₹454/unit), BOM cycle detection, QC gate, INV-GL & enforce ledger", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);

    const rmAcc: any = await Account.findOne({ tenantId: T, code: "114210" }).lean();
    const fgAcc: any = await Account.findOne({ tenantId: T, code: "114230" }).lean();
    const wipAcc: any = await Account.findOne({ tenantId: T, code: "114220" }).lean();

    const { party: vendor } = await upsertPartyWithRole({
      tenantId: T,
      legalName: "Glass Supply Co",
      role: "vendor",
      actorUserId: adminId,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });

    const { item: rmBlank } = await upsertItem({
      tenantId: T,
      code: "RM-BLANK",
      name: "Optical Glass Blank",
      kind: "stock",
      valuation: "fifo",
      standardCostMinor: 40000, // ₹400 each
      accounts: { inventory: rmAcc._id },
    });
    const { item: fgLens } = await upsertItem({
      tenantId: T,
      code: "FG-LENS",
      name: "Progressive Coated Lens",
      kind: "stock",
      valuation: "fifo",
      standardCostMinor: 60000, // Standard differs intentionally so actual costing proves GT-MFG-1 (₹454)
      accounts: { inventory: fgAcc._id },
    });

    // Receive 200 RM-BLANK @ ₹400 (₹80,000 total) via inventory.transfer receipt
    const { doc: rec } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      data: {
        operation: "receipt",
        partyId: vendor._id,
        scheduledAt: new Date("2026-11-05"),
        lines: [{ itemId: rmBlank._id, qtyDemand: 200, qtyDone: 200, unitCostMinor: 40000 }],
      },
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(rec._id),
      action: "validate",
      payload: { doneAt: "2026-11-05" },
      actor: { kind: "user", id: adminId, role: "admin" },
      idempotencyKey: "mfg-rm-rec-1",
    });

    // WorkCentre & Routing
    const wcRes = await (
      await postWorkCentre(
        new NextRequest("http://localhost/api/v2/manufacturing/work-centres", {
          method: "POST",
          body: JSON.stringify({
            code: "WC-GRIND",
            name: "Grinding Bay 1",
            hourlyOverheadRateMinor: 50000, // ₹500/hr
            hourlyLabourRateMinor: 30000, // ₹300/hr
          }),
        }),
      )
    ).json();
    const wcId = wcRes.workCentre._id;

    const rtRes = await (
      await postRouting(
        new NextRequest("http://localhost/api/v2/manufacturing/routings", {
          method: "POST",
          body: JSON.stringify({
            code: "RT-LENS",
            name: "Grind & Coat",
            operations: [{ seq: 10, name: "Precision Grind", workCentreId: wcId, setupMinutes: 60, runMinutesPerUnit: 5 }],
          }),
        }),
      )
    ).json();

    // BOM v1 + cycle prevention
    const bomRes = await (
      await postBom(
        new NextRequest("http://localhost/api/v2/manufacturing/boms", {
          method: "POST",
          body: JSON.stringify({
            itemId: String(fgLens._id),
            qtyBase: 1,
            routingId: rtRes.routing._id,
            lines: [{ itemId: String(rmBlank._id), itemCode: "RM-BLANK", qtyPer: 1, operationSeq: 10 }],
          }),
        }),
      )
    ).json();
    expect(bomRes.bom.version).toBe(1);
    expect(bomRes.rollup.unitCostMinor).toBeGreaterThan(40000);

    const cycleRes = await postBom(
      new NextRequest("http://localhost/api/v2/manufacturing/boms", {
        method: "POST",
        body: JSON.stringify({
          itemId: String(rmBlank._id),
          qtyBase: 1,
          lines: [{ itemId: String(fgLens._id), qtyPer: 1 }],
        }),
      }),
    );
    expect(cycleRes.status).toBe(422);
    expect((await cycleRes.json()).code).toBe("BOM_CYCLE");

    // Kernel Production Order: 100 FG-LENS -> confirm -> release
    const { doc: mo } = await createDocument({
      tenantId: T,
      docType: "mfg.production_order",
      data: {
        header: { productId: fgLens._id, quantity: 100, responsibleId: adminId, scheduledDate: new Date("2026-11-10") },
      },
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    expect(mo.kernelMode).toBe(true);
    expect(mo.productionStatus).toBe("demand_forecast");
    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(mo._id), action: "confirm", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "mo-conf" });
    await transition({ tenantId: T, docType: "mfg.production_order", docId: String(mo._id), action: "release", actor: { kind: "user", id: adminId, role: "admin" }, idempotencyKey: "mo-rel" });

    // GT-MFG-1 Step 1: Issue 100 x ₹400 = ₹40,000 RM into WIP
    const rawIss = await postIssue(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${mo._id}/issue`, {
        method: "POST",
        body: JSON.stringify({ occurredAt: "2026-11-10" }),
      }),
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    const issRes = await rawIss.json();
    expect(rawIss.status, JSON.stringify(issRes)).toBe(200);
    expect(issRes.totalIssuedMinor).toBe(4000000);

    // GT-MFG-1 Step 2: Report 10 machine hrs @ ₹500 (₹5,000) + 8 labour hrs @ ₹300 (₹2,400) + ₹2,000 scrap
    const rawOp = await postReportOp(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${mo._id}/report-operation`, {
        method: "POST",
        body: JSON.stringify({
          operationSeq: 10,
          workCentreId: wcId,
          goodQty: 100,
          scrapQty: 5,
          downtimeMinutes: 15,
          downtimeReason: "Wheel calibration",
          machineHours: 10,
          labourHours: 8,
          scrapValueMinor: 200000,
          occurredAt: "2026-11-11",
        }),
      }),
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    const opRes = await rawOp.json();
    expect(rawOp.status, JSON.stringify(opRes)).toBe(201);
    expect(opRes.costing.overheadMinor).toBe(500000);
    expect(opRes.costing.labourMinor).toBe(240000);
    expect(opRes.costing.scrapCreditMinor).toBe(200000);
    expect(opRes.costing.wipBalanceMinor).toBe(4540000); // ₹45,400

    // QC failure blocks completion cleanly (422 INSPECTION_FAILED)
    const badQcRes = await postComplete(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${mo._id}/complete`, {
        method: "POST",
        body: JSON.stringify({
          completedQty: 100,
          inspectionChecklist: [{ check: "Diopter check", passed: false, measured: "out" }],
        }),
      }),
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    expect(badQcRes.status).toBe(422);

    // GT-MFG-1 Step 3: Pass QC & Complete 100 units -> ₹45,400 / 100 = ₹454.00 per unit (45400 paise) + Close MO!
    const rawComp = await postComplete(
      new NextRequest(`http://localhost/api/v2/manufacturing/orders/${mo._id}/complete`, {
        method: "POST",
        body: JSON.stringify({
          completedQty: 100,
          closeOrder: true,
          occurredAt: "2026-11-12",
          inspectionChecklist: [{ check: "Diopter check", passed: true, measured: "0.00D" }],
        }),
      }),
      { params: Promise.resolve({ id: String(mo._id) }) },
    );
    const compJson = await rawComp.json();
    expect(rawComp.status, JSON.stringify(compJson)).toBe(200);
    expect(compJson.fgValueMinor).toBe(4540000);
    expect(compJson.actualUnitCostMinor).toBe(45400); // ₹454.00/unit!
    expect(compJson.mo.productionStatus).toBe("closed");
    expect(compJson.mo.costing.wipBalanceMinor).toBe(0);

    // INV-GL tie: RM (₹40,000 remaining) + FG (₹45,400) + WIP (₹0) === GL balances on inventory accounts!
    const layers = await ValuationLayer.find({ tenantId: T, qtyRemaining: { $gt: 0 } }).lean<any[]>();
    const totalValuationMinor = layers.reduce((s, l) => s + Number(l.valueRemainingMinor || 0), 0);
    expect(totalValuationMinor).toBe(8540000);

    const invBals = await LedgerBalance.find({
      tenantId: T,
      accountId: { $in: [rmAcc._id, wipAcc._id, fgAcc._id] },
    }).lean<any[]>();
    const glInvMinor = invBals.reduce((s, b) => s + Number(b.debitMinor || 0) - Number(b.creditMinor || 0), 0);
    expect(glInvMinor).toBe(totalValuationMinor);

    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  }, 60_000);
});

