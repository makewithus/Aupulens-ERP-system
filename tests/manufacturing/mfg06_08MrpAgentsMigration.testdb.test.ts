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
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import Bom from "@/models/manufacturing/Bom";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import OperationReport from "@/models/manufacturing/OperationReport";
import Routing from "@/models/manufacturing/Routing";
import WorkCentre from "@/models/manufacturing/WorkCentre";
import SaleOrder from "@/models/sales/SaleOrder";
import Party from "@/models/shared/Party";
import ItemMaster from "@/models/shared/ItemMaster";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { upsertItem } from "@/lib/masters/itemService";
import { computeWorkCentreOee } from "@/lib/manufacturing/mrpAndAgents";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { GET as getMrp, POST as runMfgAgents } from "@/app/api/v2/manufacturing/mrp/route";
import { POST as postMfgMigration } from "@/app/api/v2/manufacturing/migration/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("Stage 7 MFG-06..08: MRP finite capacity, real OEE, manufacturing agents & MM1..MM4 migration", () => {
  const T = "tenant-mfg06-08";
  const adminId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      BillOfMaterial.init(),
      Bom.init(),
      ManufacturingOrder.init(),
      OperationReport.init(),
      Routing.init(),
      WorkCentre.init(),
      SaleOrder.init(),
      Party.init(),
      ItemMaster.init(),
      Location.init(),
      StockLedgerMove.init(),
      StockQuant.init(),
      ValuationLayer.init(),
    ]);
    await Organization.create({
      name: "Mfg Wave2 Co",
      subdomain: T,
      ownerUserId: adminId,
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { manufacturing: { enabled: false } },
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

  it("MFG-06..08: MRP net explosion, capacity overload, real OEE (null until reports exist), agents, evals & MM1..MM4", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const rmAcc: any = await Account.findOne({ tenantId: T, code: "114210" }).lean();
    const fgAcc: any = await Account.findOne({ tenantId: T, code: "114230" }).lean();

    const { party: customer } = await upsertPartyWithRole({
      tenantId: T,
      legalName: "Optical Retail Ltd",
      role: "customer",
      actorUserId: adminId,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });
    const { item: rm } = await upsertItem({
      tenantId: T,
      code: "RM-RESIN",
      name: "Optical Resin",
      kind: "stock",
      valuation: "fifo",
      standardCostMinor: 20000,
      accounts: { inventory: rmAcc._id },
    });
    const { item: fg } = await upsertItem({
      tenantId: T,
      code: "FG-FRAME",
      name: "Frame Pro",
      kind: "stock",
      valuation: "fifo",
      standardCostMinor: 50000,
      accounts: { inventory: fgAcc._id },
    });

    // MM1 legacy BOM ready for migration
    await BillOfMaterial.create({
      tenantId: T,
      header: { productId: fg._id, bomType: "mrp", quantity: 1, reference: "LEGACY-BOM-1" },
      components_tab: [{ productId: rm._id, quantity: 2 }],
    });

    // WorkCentre with tight 4h/day capacity & Routing requiring 60 mins/unit -> 50 units over 1 day overloads WC
    const wc = await WorkCentre.create({
      tenantId: T,
      code: "WC-MOLD",
      name: "Molding Line",
      capacityHoursPerDay: 4,
      shiftsPerDay: 1,
      hourlyOverheadRateMinor: 20000,
      hourlyLabourRateMinor: 10000,
      efficiencyPct: 90,
    });
    const routing = await Routing.create({
      tenantId: T,
      code: "RT-FRAME",
      name: "Mold & Finish",
      operations: [{ seq: 10, name: "Mold", workCentreId: wc._id, setupMinutes: 30, runMinutesPerUnit: 60 }],
    });

    // Run MM1..MM4 migration (converts BillOfMaterial -> Bom, flips kernel.manufacturing.enabled = true)
    const migJson = await (
      await postMfgMigration(
        new NextRequest("http://localhost/api/v2/manufacturing/migration", {
          method: "POST",
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).json();
    expect(migJson.report.steps.mm1_legacyBomsMigrated).toBe(1);
    expect(migJson.report.steps.mm4_kernelEnabled).toBe(true);

    const migratedBom = await Bom.findOne({ tenantId: T, itemId: fg._id });
    expect(migratedBom).toBeTruthy();
    await Bom.updateOne({ _id: migratedBom!._id }, { $set: { routingId: routing._id } });

    // Confirm a Sales Order for 50 units due in 1 day -> triggers MRP shortfall + WC overload
    await SaleOrder.create({
      tenantId: T,
      partyId: customer._id,
      status: "confirmed",
      header: { name: "SO-MRP-1", dateOrder: new Date(), validityDate: new Date(Date.now() + 12 * 3600_000) },
      orderLines: [{ productId: fg._id, name: "Frame Pro", productQty: 50, qtyDelivered: 0, priceUnit: 1000, taxIds: [], discount: 0, priceSubtotal: 50000 }],
      totals: { amountUntaxed: 50000, amountTax: 0, amountTotal: 50000 },
      createdBy: adminId,
    } as any);

    // Before OperationReports: OEE must be strictly null (zero hardcoded numbers!)
    const initialOee = await computeWorkCentreOee({ tenantId: T, workCentreId: String(wc._id) });
    expect(initialOee[0].oee).toBeNull();

    // MRP GET with horizonDays=1 detects MO shortfall (50), PR shortfall (100 RM), and WC overload (> 3.6h capacity)
    const mrpJson = await (await getMrp(new NextRequest("http://localhost/api/v2/manufacturing/mrp?horizonDays=1"))).json();
    expect(mrpJson.mrp.suggestedProductionOrders[0].qtyNeeded).toBe(50);
    expect(mrpJson.mrp.suggestedPurchaseRequisitions[0].qtyShortfall).toBe(100);
    expect(mrpJson.mrp.workCentreLoads[0].overloaded).toBe(true);

    // Log a real OperationReport with scrap > 5% -> real OEE computes & shopfloor-assistant flags it
    const dummyMo = await ManufacturingOrder.create({
      tenantId: T,
      header: { name: "MO-OEE-1", productId: fg._id, quantity: 10, responsibleId: adminId },
      productionStatus: "in_progress",
      kernelMode: true,
    });
    await OperationReport.create({
      tenantId: T,
      moId: dummyMo._id,
      operationSeq: 10,
      workCentreId: wc._id,
      goodQty: 90,
      scrapQty: 10,
      downtimeMinutes: 60,
      machineHours: 8,
      labourHours: 8,
    });

    const agentsJson = await (await runMfgAgents(new NextRequest("http://localhost/api/v2/manufacturing/mrp", { method: "POST" }))).json();
    expect(agentsJson.planner.moProposalsCreated).toBe(1);
    expect(agentsJson.planner.prProposalsCreated).toBe(1);
    expect(agentsJson.shopfloor.flagsRaised).toBeGreaterThanOrEqual(1);
    expect(agentsJson.shopfloor.oee[0].oee).toBeGreaterThan(0);
    expect(agentsJson.shopfloor.oee[0].oee).toBeLessThan(1);

    const evals = runMockedFinanceEvalSuites(["EVAL-production-planner", "EVAL-shopfloor-assistant"]);
    expect(evals["EVAL-production-planner"].passed).toBe(true);
    expect(evals["EVAL-shopfloor-assistant"].passed).toBe(true);
  }, 60_000);
});

