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
import FreightProvider from "@/models/manufacturing/FreightProvider";
import LegacyShipment from "@/models/manufacturing/Shipment";
import CustomsClearance from "@/models/manufacturing/CustomsClearance";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import CustomsEntry from "@/models/logistics/CustomsEntry";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiEvent from "@/models/ai/AiEvent";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { postEvent } from "@/lib/accounting/postEvent";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { upsertItem } from "@/lib/masters/itemService";
import { createDocument, transition } from "@/lib/kernel";
import { createLogisticsShipment } from "@/lib/logistics/logisticsKernel";
import {
  getLogisticsNavConfig,
  getManufacturingSidebarForTenant,
  resolveLogisticsRoute,
} from "@/lib/navigation/logisticsCarveout";
import { runTradeComplianceForTenant } from "@/lib/logistics/tradeComplianceAgent";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { GET as getShipments, POST as postShipment } from "@/app/api/v2/logistics/shipments/route";
import { POST as postTracking } from "@/app/api/v2/logistics/shipments/[id]/tracking/route";
import { POST as postCustoms } from "@/app/api/v2/logistics/customs/route";
import { POST as postCustomsAssess } from "@/app/api/v2/logistics/customs/[id]/assess/route";
import { POST as postFreightBill } from "@/app/api/v2/logistics/freight-bill/route";
import { GET as getLogMigration, POST as postLogMigration } from "@/app/api/v2/logistics/migration/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("Stage 7 LOG-01..07: Logistics Carveout, Carrier Role, Real Transit, Customs+Freight LOG GL, Compliance Agent & LM1..LM4", () => {
  const T = "tenant-log01-07";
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
      FreightProvider.init(),
      LegacyShipment.init(),
      CustomsClearance.init(),
      LogisticsShipment.init(),
      CustomsEntry.init(),
      ItemMaster.init(),
      Party.init(),
      PartyRole.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiEvent.init(),
    ]);
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      JournalEntry.collection.deleteMany({ tenantId: T }),
      JournalLine.collection.deleteMany({ tenantId: T }),
      LedgerBalance.deleteMany({ tenantId: T }),
      Location.deleteMany({ tenantId: T }),
      StockLedgerMove.collection.deleteMany({ tenantId: T }),
      StockQuant.deleteMany({ tenantId: T }),
      ValuationLayer.deleteMany({ tenantId: T }),
      InventoryTransfer.deleteMany({ tenantId: T }),
      FreightProvider.deleteMany({ tenantId: T }),
      LegacyShipment.deleteMany({ tenantId: T }),
      CustomsClearance.deleteMany({ tenantId: T }),
      LogisticsShipment.deleteMany({ tenantId: T }),
      CustomsEntry.deleteMany({ tenantId: T }),
      ItemMaster.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
    ]);

    await Organization.create({
      name: "Logistics Carveout Tenant",
      subdomain: T,
      ownerUserId: new mongoose.Types.ObjectId(adminId),
      settings: {
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        modules: { logistics: { enabled: false } },
        kernel: { inventory: { enabled: true }, logistics: { enabled: false } },
      },
    } as any);

    await applyStartingChart({
      tenantId: T,
      createdBy: adminId,
      rows: inStartingChart(["trading", "manufacturing"]),
    });
    await ensureDefaultPostingRules(null);
  });

  afterAll(async () => {
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      AccountRole.deleteMany({ tenantId: T }),
      JournalEntry.collection.deleteMany({ tenantId: T }),
      JournalLine.collection.deleteMany({ tenantId: T }),
      LedgerBalance.deleteMany({ tenantId: T }),
      Location.deleteMany({ tenantId: T }),
      StockLedgerMove.collection.deleteMany({ tenantId: T }),
      StockQuant.deleteMany({ tenantId: T }),
      ValuationLayer.deleteMany({ tenantId: T }),
      InventoryTransfer.deleteMany({ tenantId: T }),
      FreightProvider.deleteMany({ tenantId: T }),
      LegacyShipment.deleteMany({ tenantId: T }),
      CustomsClearance.deleteMany({ tenantId: T }),
      LogisticsShipment.deleteMany({ tenantId: T }),
      CustomsEntry.deleteMany({ tenantId: T }),
      ItemMaster.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
    ]);
  });

  it("LOG-01..05: flag-gated carveout, carrier PartyRole, real transit hours, and LOG customs+freight under enforce + INV-GL zero diff", async () => {
    (auth as any).mockResolvedValue({ user: { id: adminId, name: "Log Admin", role: "admin", tenantId: T } });
    const actor = { kind: "user" as const, id: adminId, name: "Log Admin", role: "admin" };

    // LOG-04: Default toggle off keeps manufacturing sidebar intact and carveout routes null
    expect(getLogisticsNavConfig(false).enabled).toBe(false);
    expect(resolveLogisticsRoute("/manufacturing/shipments", false)).toBeNull();
    expect(getManufacturingSidebarForTenant(false).some((s) => s.items.some((i) => i.title === "Shipping and Trade"))).toBe(true);
    expect(getLogisticsNavConfig(true).enabled).toBe(true);
    expect(resolveLogisticsRoute("/manufacturing/shipments", true)).toBe("/logistics");
    expect(getManufacturingSidebarForTenant(true).some((s) => s.items.some((i) => i.title === "Shipping and Trade"))).toBe(false);

    // Seed initial bank balance (₹10,000 -> Bank Dr / Capital Cr) so bank payment passes enforce floor
    const bankAcc = await Account.findOne({ tenantId: T, code: "110210" }).lean<any>();
    const capAcc = await Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean<any>();
    const invAcc = await Account.findOne({ tenantId: T, code: "114110" }).lean<any>();
    const igstAcc = await Account.findOne({ tenantId: T, code: "113230" }).lean<any>();

    await postEvent(
      { tenantId: T, actor },
      {
        type: "journal.manual.posted",
        docId: new mongoose.Types.ObjectId().toString(),
        occurredAt: new Date("2026-12-01"),
        payload: {
          docNumber: "INIT-BANK-1",
          description: "Initial capital funding",
          lines: [
            { accountId: String(bankAcc._id), debit: 50000, credit: 0, label: "Bank opening" },
            { accountId: String(capAcc._id), debit: 0, credit: 50000, label: "Share capital" },
          ],
        },
      },
    );

    const { party: overseasSupplier } = await upsertPartyWithRole({
      tenantId: T,
      legalName: "Carl Zeiss Vision AG",
      role: "vendor",
      actorUserId: adminId,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });

    const { item: impItem } = await upsertItem({
      tenantId: T,
      code: "IMP-OPT-01",
      name: "Imported Optical Glass Blank",
      kind: "stock",
      valuation: "fifo",
      standardCostMinor: 100000, // ₹1,000
      accounts: { inventory: invAcc._id },
    });

    // Receive 10 units @ ₹1,000 = ₹10,000 (1,000,000 minor)
    const { doc: rec } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      data: {
        operation: "receipt",
        partyId: overseasSupplier._id,
        scheduledAt: new Date("2026-12-05"),
        lines: [{ itemId: impItem._id, qtyDemand: 10, qtyDone: 10, unitCostMinor: 100000 }],
      },
      actor,
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(rec._id),
      action: "validate",
      payload: { doneAt: "2026-12-05" },
      actor,
      idempotencyKey: "log-rec-1",
    });

    // Enable logistics flags before exercising enabled LOG-01..05 routes (flag-off 403 is pinned in f45Wave3Blockers).
    await Organization.updateOne(
      { subdomain: T },
      { $set: { "settings.modules.logistics.enabled": true, "settings.kernel.logistics.enabled": true } },
    );

    // LOG-01..03: Create LogisticsShipment linked to receipt transfer & carrier role; computedTransitHours starts null
    const shpRes = await postShipment(
      new NextRequest("http://localhost/api/v2/logistics/shipments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          shipmentNumber: "SHP-IMP-001",
          mode: "air",
          direction: "inbound",
          carrierName: "Blue Dart Aviation",
          transferId: String(rec._id),
          origin: "FRA Frankfurt",
          destination: "BOM Mumbai",
          awbNumber: "BD-AWB-7788",
          goodsValueMinor: 1_000_000,
          hsCodes: ["90015000"],
        }),
      }),
    );
    expect(shpRes.status).toBe(201);
    const { shipment } = await shpRes.json();
    expect(shipment.computedTransitHours).toBeNull();
    expect(
      await PartyRole.exists({ tenantId: T, partyId: shipment.carrierPartyId, role: "carrier" }),
    ).toBeTruthy();

    // Idempotent tracking webhook: in_transit (T0) -> duplicate -> delivered (+24h) => computedTransitHours === 24
    const t0 = "2026-12-06T08:00:00.000Z";
    const t1 = "2026-12-07T08:00:00.000Z";
    const tr1 = await postTracking(
      new NextRequest(`http://localhost/api/v2/logistics/shipments/${shipment._id}/tracking`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "in_transit", at: t0, location: "FRA", externalEventId: "evt-t1" }),
      }),
      { params: Promise.resolve({ id: String(shipment._id) }) },
    );
    expect(tr1.status).toBe(200);
    expect((await tr1.json()).shipment.computedTransitHours).toBeNull();

    const trDup = await postTracking(
      new NextRequest(`http://localhost/api/v2/logistics/shipments/${shipment._id}/tracking`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "in_transit", at: t0, location: "FRA", externalEventId: "evt-t1" }),
      }),
      { params: Promise.resolve({ id: String(shipment._id) }) },
    );
    expect((await trDup.json()).deduplicated).toBe(true);

    const tr2 = await postTracking(
      new NextRequest(`http://localhost/api/v2/logistics/shipments/${shipment._id}/tracking`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "delivered", at: t1, location: "BOM", externalEventId: "evt-t2" }),
      }),
      { params: Promise.resolve({ id: String(shipment._id) }) },
    );
    const jTr2 = await tr2.json();
    expect(jTr2.shipment.state).toBe("delivered");
    expect(jTr2.shipment.computedTransitHours).toBe(24);

    // LOG-05: Customs assessment (BCD 10% = 100,000 + SWS 10% = 10,000 => 110,000 landed; IGST 18% of 1,110,000 = 199,800 ITC)
    const custRes = await postCustoms(
      new NextRequest("http://localhost/api/v2/logistics/customs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          entryNumber: "BOE-2026-001",
          declarationType: "import",
          shipmentId: String(shipment._id),
          transferId: String(rec._id),
          customsOffice: "Nhava Sheva INNSA1",
          items: [
            {
              description: "Optical Glass Blank",
              hsCode: "90015000",
              qty: 10,
              assessableValueMinor: 1_000_000,
              bcdRate: 10,
              swsRate: 10,
              igstRate: 18,
            },
          ],
        }),
      }),
    );
    expect(custRes.status).toBe(201);
    const { entry } = await custRes.json();

    const assessRes = await postCustomsAssess(
      new NextRequest(`http://localhost/api/v2/logistics/customs/${entry._id}/assess`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "assess", date: "2026-12-08" }),
      }),
      { params: Promise.resolve({ id: String(entry._id) }) },
    );
    const assessJson = await assessRes.json();
    expect(assessRes.status, JSON.stringify(assessJson)).toBe(200);
    expect(assessJson.entry.totalLandedDutyMinor).toBe(110_000);
    expect(assessJson.entry.igstMinor).toBe(199_800);
    expect(assessJson.entry.totalPayableMinor).toBe(309_800);

    // Pay customs duty challan
    const payRes = await postCustomsAssess(
      new NextRequest(`http://localhost/api/v2/logistics/customs/${entry._id}/assess`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pay", date: "2026-12-08" }),
      }),
      { params: Promise.resolve({ id: String(entry._id) }) },
    );
    expect((await payRes.json()).entry.state).toBe("paid");

    // Carrier freight bill on inbound landed shipment: ₹500 freight + ₹90 GST = ₹590
    const frRes = await postFreightBill(
      new NextRequest("http://localhost/api/v2/logistics/freight-bill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          shipmentId: String(shipment._id),
          freightMinor: 50_000,
          gstMinor: 9_000,
          expenseScope: "inventory_landed",
          billRef: "FR-BD-101",
          date: "2026-12-08",
        }),
      }),
    );
    const frJson = await frRes.json();
    expect(frRes.status, JSON.stringify(frJson)).toBe(200);

    // Verify INV-GL zero diff: ValuationLayer total (1,000,000 + 110,000 + 50,000 = 1,160,000) === Inventory GL (114110)
    const layers = await ValuationLayer.find({ tenantId: T }).lean<any[]>();
    const layerTotalMinor = layers.reduce((s, l) => s + Number(l.valueRemainingMinor || 0), 0);
    expect(layerTotalMinor).toBe(1_160_000);

    const invBal = await LedgerBalance.findOne({ tenantId: T, accountId: invAcc._id }).lean<any>();
    const invGlMinor = Number(invBal.debitMinor || 0) - Number(invBal.creditMinor || 0);
    expect(invGlMinor).toBe(1_160_000);
    expect(invGlMinor - layerTotalMinor).toBe(0);

    const igstBal = await LedgerBalance.findOne({ tenantId: T, accountId: igstAcc._id }).lean<any>();
    const igstGlMinor = Number(igstBal.debitMinor || 0) - Number(igstBal.creditMinor || 0);
    expect(igstGlMinor).toBe(208_800); // 199,800 customs IGST + 9,000 freight IGST

    // Verify accounting invariants pass with zero failures
    const invCheck = await checkLedgerInvariants(T);
    expect(invCheck.ok).toBe(true);

    const listJson = await (await getShipments(new NextRequest("http://localhost/api/v2/logistics/shipments"))).json();
    expect(listJson.items.length).toBeGreaterThanOrEqual(1);
  });

  it("LOG-06..07: trade-compliance agent + 200-item eval suite + LM1..LM4 migration from Manufacturing models", async () => {
    (auth as any).mockResolvedValue({ user: { id: adminId, name: "Log Admin", role: "admin", tenantId: T } });
    const actor = { kind: "user" as const, id: adminId, name: "Log Admin", role: "admin" };

    // Outbound domestic shipment > ₹50,000 without e-way bill + bad HS customs entry
    await createLogisticsShipment({
      tenantId: T,
      shipmentNumber: "SHP-DOM-999",
      direction: "outbound",
      origin: "Mumbai MH",
      destination: "Bengaluru KA",
      goodsValueMinor: 8_500_000, // ₹85,000 > ₹50k
      actor,
    });
    await CustomsEntry.create({
      tenantId: T,
      entryNumber: "BOE-BAD-HS",
      declarationType: "import",
      customsOffice: "BLR Air",
      items: [{ description: "Optical lens blank", hsCode: "BAD", qty: 1, assessableValueMinor: 100000, bcdRate: 10, swsRate: 10, igstRate: 18, bcdMinor: 0, swsMinor: 0, igstMinor: 0 }],
    });

    const comp = await runTradeComplianceForTenant(T);
    expect(comp.flagsRaised).toBeGreaterThanOrEqual(2);
    expect(comp.proposalsCreated).toBeGreaterThanOrEqual(1);

    const evalRes = await runMockedFinanceEvalSuites(["EVAL-trade-compliance"]);
    expect(evalRes["EVAL-trade-compliance"].passed).toBe(true);
    expect(evalRes["EVAL-trade-compliance"].score).toBe(1);

    // Seed legacy Manufacturing models & verify LM1..LM4 migrates without touching legacy docs
    await FreightProvider.create({
      tenantId: T,
      providerName: "DTDC Express Ltd",
      providerCode: "DTDC-01",
      providerType: "road",
      contactPerson: "Ops",
      contactEmail: "ops@dtdc.example",
      contactPhone: "9876543210",
    });
    const legShp = await LegacyShipment.create({
      tenantId: T,
      shipmentNumber: "LEG-SHP-01",
      customerName: "Vision Care",
      origin: "DEL",
      destination: "JAI",
      freightProvider: "DTDC Express Ltd",
      shipmentType: "road",
      weight: 12,
      volume: 1,
      items: [{ description: "Frame Box", hsCode: "90031900", quantity: 10, weight: 12, value: 12000 }],
      totalValue: 12000,
      currency: "INR",
    });
    await CustomsClearance.create({
      tenantId: T,
      clearanceNumber: "LEG-CC-01",
      shipmentId: legShp._id,
      shipmentNumber: "LEG-SHP-01",
      customsOffice: "ICD Tughlakabad",
      country: "IN",
      declarationType: "export",
      totalValue: 12000,
    });

    // Reset flags to false before testing LM1..LM4 dry-run -> apply cutover.
    await Organization.updateOne(
      { subdomain: T },
      { $set: { "settings.modules.logistics.enabled": false, "settings.kernel.logistics.enabled": false } },
    );

    const dry = await (await getLogMigration(new NextRequest("http://localhost/api/v2/logistics/migration"))).json();
    expect(dry.report.dryRun).toBe(true);
    expect(dry.report.steps.lm1_carriersLinked).toBeGreaterThanOrEqual(1);
    expect(dry.report.steps.lm2_shipmentsMigrated).toBeGreaterThanOrEqual(1);
    expect(dry.report.steps.lm3_customsEntriesMigrated).toBeGreaterThanOrEqual(1);
    expect(dry.report.steps.lm4_logisticsEnabled).toBe(false);

    const applied = await (
      await postLogMigration(
        new NextRequest("http://localhost/api/v2/logistics/migration", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).json();
    expect(applied.report.steps.lm4_logisticsEnabled).toBe(true);
    expect(await LogisticsShipment.exists({ tenantId: T, shipmentNumber: "LEG-SHP-01" })).toBeTruthy();
    expect(await CustomsEntry.exists({ tenantId: T, entryNumber: "LEG-CC-01" })).toBeTruthy();
    // Legacy Shipment stays intact for backward compatibility
    expect(await LegacyShipment.exists({ tenantId: T, shipmentNumber: "LEG-SHP-01" })).toBeTruthy();
  });
});

