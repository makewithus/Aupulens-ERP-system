import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const run = process.env.QA_RUN_DB_TESTS === "1";

let activeUser: { id: string; tenantId: string; role: string; name: string } = {
  id: "",
  tenantId: "",
  role: "admin",
  name: "Admin",
};

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: activeUser })),
}));

import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import Organization from "@/models/admin/Organization";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiEvent from "@/models/ai/AiEvent";
import CrmAccount from "@/models/crm/Account";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmQuote from "@/models/crm/Quote";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Location from "@/models/inventory/Location";
import Product from "@/models/inventory/Product";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import RevenueSchedule from "@/models/sales/RevenueSchedule";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Subscription from "@/models/sales/Subscription";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import DocumentAudit from "@/models/shared/DocumentAudit";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { scanAndProposeCollections } from "@/lib/agents/arCollector";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { decideProposal } from "@/lib/agents/proposals";
import { createDocument, transition } from "@/lib/kernel";
import {
  evaluateCreditHoldOrder,
  runSalesDeskPricingInsightSweep,
} from "@/lib/sales/salesAgents";

function makeReq(url: string, opts?: { method?: string; body?: unknown; headers?: Record<string, string> }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: {
      ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts?.headers ?? {}),
    },
    ...(opts?.body !== undefined ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) } : {}),
  });
}

describe.skipIf(!run)("Stage 7 Wave 1 SAL-05..08: Subscriptions/RevRec, Sales Agents & Evals, SM1..SM6 Migration", () => {
  const USER_ID = new mongoose.Types.ObjectId().toString();
  const ACTOR = { kind: "user" as const, id: USER_ID, name: "Sales Admin", role: "admin" };

  beforeAll(async () => {
    const connectDB = (await import("@/lib/db")).default;
    await connectDB();
    await Promise.all([
      Organization.init(),
      Account.init(),
      Party.init(),
      PartyRole.init(),
      ItemMaster.init(),
      Warehouse.init(),
      Location.init(),
      InventoryTransfer.init(),
      StockQuant.init(),
      ValuationLayer.init(),
      StockLedgerMove.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      DocTransitionRecord.init(),
      DocumentAudit.init(),
      AiEvent.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      Customer.init(),
      SalesQuotation.init(),
      SaleOrder.init(),
      SalesInvoice.init(),
      Subscription.init(),
      RevenueSchedule.init(),
      DeliveryChallan.init(),
      CrmQuote.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 60_000);

  beforeEach(() => {
    activeUser = { id: USER_ID, tenantId: "t-sal7f-default", role: "admin", name: "Sales Admin" };
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it("SAL-05: subscription invoices post to contract liability and monthly job recognises exact-paise revenue over 3 periods", async () => {
    const T = "t-sal-revrec";
    activeUser = { id: USER_ID, tenantId: T, role: "admin", name: "Admin" };
    await Organization.create({
      subdomain: T,
      name: "Tenant RevRec",
      ownerUserId: new mongoose.Types.ObjectId(USER_ID),
      tier: "enterprise",
      isActive: true,
      subscriptionStatus: "active",
      settings: {
        state: "Karnataka",
        gstin: "29AAACA0001A1Z5",
        ledger: { guardMode: "enforce" },
        kernel: { sales: { enabled: true } },
      },
    } as any);
    await ensureChartOfAccounts(T, USER_ID);
    await ensureDefaultPostingRules();

    const cust = await Customer.create({
      tenantId: T,
      header: { name: "Cloud Client", displayName: "Cloud Client" },
      gstin: "29AAACB0002B1Z2",
      shipping_address: { state_name: "Karnataka" },
      createdBy: USER_ID,
    } as any);
    const sub = await Subscription.create({
      tenantId: T,
      customerId: cust._id,
      number: "SUB-0001",
      profileName: "Quarterly Enterprise License",
      recognition: "ratable",
      lineItems: [{ name: "Platform Seat", qty: 1, unitPrice: 10000, discount: 0, discountMode: "percent", taxRate: 18, lineTotal: 11800 }],
      totalAmount: 11800,
      subTotal: 10000,
      taxAmount: 1800,
      billEvery: 3,
      billEveryUnit: "months",
      status: "active",
      createdBy: USER_ID,
    } as any);

    const route = await import("@/app/api/v2/sales/subscriptions/recognise/route");
    const issueRes = await route.POST(
      makeReq("http://localhost/api/v2/sales/subscriptions/recognise", {
        method: "POST",
        headers: { "idempotency-key": "sub-inv-q1" },
        body: { subscriptionId: String(sub._id), invoiceDate: "2026-10-01", serviceMonths: 3 },
      }),
    );
    expect(issueRes.status).toBe(201);
    const issueBody = await issueRes.json();
    expect(issueBody.schedule.periods.map((p: any) => p.amountMinor)).toEqual([333333, 333333, 333334]);

    // Recognise period 1 (October 2026)
    const r1 = await (
      await route.POST(
        makeReq("http://localhost/api/v2/sales/subscriptions/recognise", {
          method: "POST",
          body: { asOf: "2026-10-15T12:00:00Z" },
        }),
      )
    ).json();
    expect(r1.periodsRecognised).toBe(1);
    expect(r1.totalRecognisedMinor).toBe(333333);

    // Recognise remaining 2 periods (Nov + Dec 2026)
    const r2 = await (
      await route.POST(
        makeReq("http://localhost/api/v2/sales/subscriptions/recognise", {
          method: "POST",
          body: { asOf: "2026-12-20T12:00:00Z" },
        }),
      )
    ).json();
    expect(r2.periodsRecognised).toBe(2);
    expect(r2.totalRecognisedMinor).toBe(666667);

    const schedAfter: any = await RevenueSchedule.findById(issueBody.schedule._id).lean();
    expect(schedAfter.status).toBe("completed");
    expect(schedAfter.recognisedAmountMinor).toBe(1_000_000);

    // Idempotent re-run does nothing
    const r3 = await (
      await route.POST(
        makeReq("http://localhost/api/v2/sales/subscriptions/recognise", {
          method: "POST",
          body: { asOf: "2026-12-25T12:00:00Z" },
        }),
      )
    ).json();
    expect(r3.periodsRecognised).toBe(0);

    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);
  }, 120_000);

  it("SAL-07: sales-desk draft-from, credit-controller evaluation, pricing insight, ar-collector POD citation & 100/50 evals", async () => {
    const T = "t-sal-agents";
    activeUser = { id: USER_ID, tenantId: T, role: "admin", name: "Admin" };
    await Organization.create({
      subdomain: T,
      name: "Tenant Agents",
      ownerUserId: new mongoose.Types.ObjectId(USER_ID),
      tier: "enterprise",
      isActive: true,
      subscriptionStatus: "active",
      settings: {
        state: "Karnataka",
        gstin: "29AAACA0001A1Z5",
        kernel: { inventory: { enabled: true }, sales: { enabled: true } },
      },
    } as any);
    await ensureChartOfAccounts(T, USER_ID);
    await ensureDefaultPostingRules();

    const party = await Party.create({
      tenantId: T,
      kind: "company",
      legalName: "Metro Optics",
      displayName: "Metro Optics",
      nameNorm: "metro optics",
      gstins: [{ gstin: "29AAACB0002B1Z2", stateCode: "29", status: "active" }],
      source: { module: "sales" },
    } as any);
    const cust = await Customer.create({
      tenantId: T,
      header: { name: "Metro Optics", displayName: "Metro Optics" },
      contact_details: { email: "ap@metrooptics.example" },
      createdBy: USER_ID,
    } as any);
    await Party.updateOne({ _id: party._id }, { $set: { "legacyRefs.customerIds": [String(cust._id)] } });
    await PartyRole.create({ tenantId: T, partyId: party._id, role: "customer", status: "active", terms: { currency: "INR", creditLimitMinor: 500_000 } });

    const wh = await Warehouse.create({
      tenantId: T,
      warehouseCode: "WH-1",
      name: "Main",
      status: "active",
      createdBy: new mongoose.Types.ObjectId(USER_ID),
    } as any);
    const item = await ItemMaster.create({
      tenantId: T,
      code: "FRAME-X1",
      name: "Titanium Frame X1",
      nameNorm: "titanium frame x1",
      kind: "stock",
      uom: { base: "PCS" },
      valuation: "moving_average",
      hsnSac: "9003",
      gstRate: 18,
      sale: { ok: true, listPriceMinor: 50000 }, // ₹500 list
      attributes: { marginFloorPct: 25 },
      source: { module: "inventory" },
    } as any);

    // Receive stock at ₹420 cost (margin drops to (500-420)/500 = 16% < 25% floor!)
    const { doc: rcpt } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor: ACTOR,
      idempotencyKey: "ag-rcpt",
      data: {
        operation: "receipt",
        warehouseId: wh._id,
        scheduledAt: new Date("2026-10-01T10:00:00Z"),
        lines: [{ itemId: item._id, qtyDemand: 10, qtyDone: 10, unitCostMinor: 42000 }],
      },
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(rcpt._id),
      action: "validate",
      actor: ACTOR,
      idempotencyKey: "ag-rcpt-val",
    });

    // 1. sales-desk draft-from email
    const draftRoute = await import("@/app/api/v2/sales/quotes/draft-from/route");
    const draftRes = await draftRoute.POST(
      makeReq("http://localhost/api/v2/sales/quotes/draft-from", {
        method: "POST",
        body: { emailText: "Hi team, please quote Metro Optics: 5 x FRAME-X1" },
      }),
    );
    expect(draftRes.status).toBe(201);
    const draftBody = await draftRes.json();
    expect(draftBody.proposal.agentId).toBe("sales-desk");
    expect(draftBody.quoteLines[0].unitPrice).toBe(500);
    expect(draftBody.explanations[0]).toContain("ATP avail 10");

    // Approve draft proposal via Inbox -> creates real sales.quote
    const approverActor = { kind: "user" as const, id: new mongoose.Types.ObjectId().toString(), name: "Manager", role: "admin" };
    const decided = await decideProposal({
      tenantId: T,
      proposalId: String(draftBody.proposal._id),
      decision: "approve",
      actor: approverActor,
    });
    expect(decided.proposal?.status).toBe("executed");
    const quoteCount = await SalesQuotation.countDocuments({ tenantId: T, partyId: party._id });
    expect(quoteCount).toBe(1);

    // 2. Pricing insight detects compressed 16% margin vs 25% floor
    const pricing = await runSalesDeskPricingInsightSweep(T);
    expect(pricing.proposalsCreated).toBe(1);

    // 3. credit-controller evaluates an over-limit order
    const { doc: bigOrder } = await createDocument({
      tenantId: T,
      docType: "sales.order",
      actor: ACTOR,
      idempotencyKey: "ag-big-so",
      data: {
        partyId: party._id,
        lines: [{ itemId: item._id, name: "Titanium Frame X1", qty: 20, unitPrice: 500, taxRate: 18 }],
      },
    });
    const ccEval = await evaluateCreditHoldOrder(T, String(bigOrder._id));
    expect(ccEval.decision).toBe("hold");
    expect(ccEval.proposal.agentId).toBe("credit-controller");

    // 4. ar-collector includes Order & Delivery POD citation
    const delTransfer = await InventoryTransfer.create({
      tenantId: T,
      number: "WH/OUT/2026-27/00777",
      operation: "delivery",
      state: "done",
      warehouseId: wh._id,
      doneAt: new Date("2026-10-03T10:00:00Z"),
      lines: [],
      createdBy: USER_ID,
    } as any);
    const linkedOrder = await SaleOrder.create({
      tenantId: T,
      partyId: party._id,
      customerPoRef: "PO-METRO-88",
      deliveryTransferIds: [delTransfer._id],
      header: { name: "SO-METRO-88", partnerId: cust._id, dateOrder: new Date("2026-10-01") },
      orderLines: [{ name: "Frame", productQty: 1, priceUnit: 500, priceSubtotal: 500 }],
      createdBy: USER_ID,
    } as any);
    await SalesInvoice.create({
      tenantId: T,
      number: "INV-METRO-88",
      customerId: cust._id,
      partyId: party._id,
      salesOrderId: linkedOrder._id,
      deliveryTransferIds: [delTransfer._id],
      invoiceDate: new Date("2026-10-04"),
      dueDate: new Date("2026-10-10"),
      lineItems: [{ name: "Frame", qty: 1, unitPrice: 500, discount: 0, discountMode: "percent", taxRate: 0, lineTotal: 500 }],
      taxableAmount: 500,
      totalDiscount: 0,
      totalAmount: 500,
      taxes: { tds: 0, tcs: 0, gstBreakup: [] },
      status: "overdue",
    } as any);
    const collRes = await scanAndProposeCollections(T, { asOfDate: new Date("2026-11-01") });
    expect(collRes.reminderProposalsCreated).toBe(1);
    const msgProp = await AiActionProposal.findOne({ tenantId: T, agentId: "ar-collector", actionType: "message_draft" }).lean<any>();
    expect(String(msgProp.params.body)).toContain("SO-METRO-88");
    expect(String(msgProp.params.body)).toContain("WH/OUT/2026-27/00777");

    // 5. Offline deterministic eval sets (100 quotes, 50 credit decisions)
    const evals = runMockedFinanceEvalSuites(["EVAL-sales-desk", "EVAL-credit-controller"]);
    expect(evals["EVAL-sales-desk"]).toEqual({ score: 1, passed: true });
    expect(evals["EVAL-credit-controller"]).toEqual({ score: 1, passed: true });
  }, 120_000);

  it("SAL-08: SM1..SM6 dry-run & idempotent apply, open challan conversion + legacy read-only 409 guard", async () => {
    const T = "t-sal-mig";
    activeUser = { id: USER_ID, tenantId: T, role: "admin", name: "Admin" };
    await Organization.create({
      subdomain: T,
      name: "Tenant Migration",
      ownerUserId: new mongoose.Types.ObjectId(USER_ID),
      tier: "enterprise",
      isActive: true,
      subscriptionStatus: "active",
      settings: { state: "Karnataka", kernel: { sales: { enabled: false } } },
    } as any);

    const cust = await Customer.create({
      tenantId: T,
      header: { name: "Legacy Retail", displayName: "Legacy Retail" },
      gstin: "29AAACL0001C1Z9",
      createdBy: USER_ID,
    } as any);
    const crmAcct = await CrmAccount.create({ tenantId: T, company_name: "Legacy Retail", createdBy: USER_ID } as any);
    const crmOpp = await CrmOpportunity.create({ tenantId: T, deal_name: "Legacy Opp", account_id: crmAcct._id, owner_id: USER_ID, createdBy: USER_ID } as any);
    await CrmQuote.create({
      tenantId: T,
      quote_number: "CRM-QT-001",
      opportunity_id: crmOpp._id,
      account_id: crmAcct._id,
      owner_id: USER_ID,
      validity_date: new Date("2026-12-31"),
      line_items: [{ item_name: "Lens", quantity: 2, unit_price: 500, discount_percent: 0, tax_percent: 18 }],
      status: "Sent",
      createdBy: USER_ID,
    } as any);

    const legProd = await Product.create({
      tenantId: T,
      header: { name: "Legacy Lens" },
      tab_general_information: { type: "consu", standard_price: 300 },
      createdBy: USER_ID,
    } as any);
    const im = await ItemMaster.create({
      tenantId: T,
      code: "LEG-LENS",
      name: "Legacy Lens",
      nameNorm: "legacy lens",
      kind: "stock",
      uom: { base: "PCS" },
      hsnSac: "9001",
      gstRate: 18,
      legacyRefs: { productIds: [String(legProd._id)], inventoryItemIds: [], mfgItemIds: [] },
      source: { module: "inventory" },
    } as any);

    const openDc = await DeliveryChallan.create({
      tenantId: T,
      dcNumber: "DC-001",
      customer: "Legacy Retail",
      items: [{ productId: legProd._id, description: "Legacy Lens", quantity: 3, unit: "PCS" }],
      deliveryAddress: "BLR",
      status: "issued",
    } as any);

    await SaleOrder.create({
      tenantId: T,
      header: { name: "SO-LEG-1", partnerId: cust._id, dateOrder: new Date("2026-10-01") },
      orderLines: [{ productId: legProd._id, name: "Legacy Lens", productQty: 4, priceUnit: 500, priceSubtotal: 2000 }],
      createdBy: USER_ID,
    } as any);

    const migRoute = await import("@/app/api/v2/sales/migration/route");
    const dryRes = await (await migRoute.GET(makeReq("http://localhost/api/v2/sales/migration"))).json();
    expect(dryRes.kernelEnabled).toBe(false);
    expect(dryRes.report.steps.sm1CustomersLinked).toBe(1);
    expect(dryRes.report.steps.sm2CrmQuotesCopied).toBe(1);
    expect(dryRes.report.steps.sm3ChallansMigratedToDelivery).toBe(1);

    // Apply SM1..SM6
    const applyRes = await (
      await migRoute.POST(makeReq("http://localhost/api/v2/sales/migration", { method: "POST", body: { apply: true } }))
    ).json();
    expect(applyRes.kernelEnabled).toBe(true);
    expect(applyRes.report.steps.sm6KernelSalesEnabled).toBe(true);
    expect(await SalesQuotation.countDocuments({ tenantId: T, quoteNumber: "CRM-QT-001" })).toBe(1);
    expect(await InventoryTransfer.countDocuments({ tenantId: T, "source.type": "delivery_challan" })).toBe(1);

    const migratedOrder = await SaleOrder.findOne({ tenantId: T, "header.name": "SO-LEG-1" }).lean<any>();
    expect(String(migratedOrder.orderLines[0].productId)).toBe(String(im._id));
    expect(migratedOrder.partyId).toBeTruthy();

    // Idempotent second run writes no duplicates
    const secondRun = await (
      await migRoute.POST(makeReq("http://localhost/api/v2/sales/migration", { method: "POST", body: { apply: true } }))
    ).json();
    expect(secondRun.report.steps.sm1CustomersLinked).toBe(0);
    expect(secondRun.report.steps.sm2CrmQuotesCopied).toBe(0);
    expect(secondRun.report.steps.sm3ChallansMigratedToDelivery).toBe(0);

    // Migrated DeliveryChallan is read-only (409 on PATCH/DELETE)
    const dcRoute = await import("@/app/api/sales/delivery-challans/[id]/route");
    const blockPatch = await dcRoute.PATCH(
      makeReq(`http://localhost/api/sales/delivery-challans/${openDc._id}`, {
        method: "PATCH",
        body: { notes: "Should fail" },
      }),
      { params: Promise.resolve({ id: String(openDc._id) }) },
    );
    expect(blockPatch.status).toBe(409);
  }, 60_000);
});

