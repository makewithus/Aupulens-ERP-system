import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import Organization from "@/models/admin/Organization";
import CrmAccount from "@/models/crm/Account";
import CrmActivity from "@/models/crm/Activity";
import CrmCase from "@/models/crm/Case";
import CrmContract from "@/models/crm/Contract";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmQuote from "@/models/crm/Quote";
import PartyHealth from "@/models/crm/PartyHealth";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Subscription from "@/models/sales/Subscription";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import AiEvent from "@/models/ai/AiEvent";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { linkCrmAccountToParty } from "@/lib/crm/crmKernel";
import { runDealCoachForTenant, runRenewalManagerForTenant } from "@/lib/crm/crmAgents";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { createDocument, transition } from "@/lib/kernel";
import { GET as getParty360 } from "@/app/api/v2/parties/[id]/360/route";
import { GET as getHealth, POST as postHealth } from "@/app/api/v2/crm/health/route";
import { POST as postInbound } from "@/app/api/v2/crm/inbound/route";
import { POST as postActivateSub } from "@/app/api/v2/crm/contracts/[id]/activate-subscription/route";
import { GET as getCrmMigration, POST as postCrmMigration } from "@/app/api/v2/crm/migration/route";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("Stage 7 CRM-01..08: Party 360, GT-CRM-1 Health, Inbound Triage/SLA, Subscription, Agents & CM1..CM6", () => {
  const T = "tenant-crm01-08";
  const adminId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Party.init(),
      PartyRole.init(),
      PartyHealth.init(),
      CrmAccount.init(),
      CrmActivity.init(),
      CrmCase.init(),
      CrmContract.init(),
      CrmOpportunity.init(),
      CrmQuote.init(),
      Customer.init(),
      SaleOrder.init(),
      SalesInvoice.init(),
      SalesQuotation.init(),
      Subscription.init(),
      AiEvent.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
    ]);
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      PartyHealth.deleteMany({ tenantId: T }),
      CrmAccount.deleteMany({ tenantId: T }),
      CrmActivity.deleteMany({ tenantId: T }),
      CrmCase.deleteMany({ tenantId: T }),
      CrmContract.deleteMany({ tenantId: T }),
      CrmOpportunity.deleteMany({ tenantId: T }),
      CrmQuote.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SaleOrder.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
      SalesQuotation.deleteMany({ tenantId: T }),
      Subscription.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
    ]);

    await Organization.create({
      name: "CRM Kernel Tenant",
      subdomain: T,
      ownerUserId: new mongoose.Types.ObjectId(adminId),
      settings: { kernel: { crm: { enabled: false } } },
    } as any);
  });

  afterAll(async () => {
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      PartyHealth.deleteMany({ tenantId: T }),
      CrmAccount.deleteMany({ tenantId: T }),
      CrmActivity.deleteMany({ tenantId: T }),
      CrmCase.deleteMany({ tenantId: T }),
      CrmContract.deleteMany({ tenantId: T }),
      CrmOpportunity.deleteMany({ tenantId: T }),
      CrmQuote.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      SaleOrder.deleteMany({ tenantId: T }),
      SalesInvoice.deleteMany({ tenantId: T }),
      SalesQuotation.deleteMany({ tenantId: T }),
      Subscription.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
    ]);
  });

  function mockAdminSession() {
    (auth as any).mockResolvedValue({ user: { id: adminId, name: "CRM Admin", role: "admin", tenantId: T } });
  }

  it("CRM-01 & GT-CRM-1: links CRM to existing Party by GSTIN, computes exact 68.25 -> 83.25 health score, and serves /360", async () => {
    mockAdminSession();
    const gstin = "27AAPFU0939F1ZV";
    const { party: seedParty } = await upsertPartyWithRole({
      tenantId: T,
      legalName: "Coastal Retail Traders",
      gstin,
      role: "customer",
      actorUserId: adminId,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });

    const linked = await linkCrmAccountToParty({
      tenantId: T,
      companyName: "Coastal Retail Traders Pvt Ltd",
      gstin,
      actorUserId: adminId,
    });
    expect(String(linked.party._id)).toBe(String(seedParty._id));
    expect(await Party.countDocuments({ tenantId: T, "gstins.gstin": gstin })).toBe(1);

    const asOf = new Date("2026-12-18T10:00:00.000Z");
    const d = (daysAgo: number) => new Date(asOf.getTime() - daysAgo * 86_400_000);

    // 90-day billing = ₹59,000; ₹5,900 overdue by 15 days => overdueArShare = 0.10 (-3.00), daysBeyondTerms = 15 (-3.75)
    await SalesInvoice.create([
      {
        tenantId: T,
        number: "INV-CRT-001",
        partyId: seedParty._id,
        invoiceDate: d(20),
        dueDate: d(5),
        lineItems: [{ name: "Retail Lot", qty: 1, unitPrice: 53100, discount: 0, discountMode: "amount", taxRate: 0, lineTotal: 53100 }],
        taxableAmount: 53100,
        totalAmount: 53100,
        markedFullyPaid: true,
        status: "paid",
      },
      {
        tenantId: T,
        number: "INV-CRT-002",
        partyId: seedParty._id,
        invoiceDate: d(45),
        dueDate: d(15),
        lineItems: [{ name: "Addon Lot", qty: 1, unitPrice: 5900, discount: 0, discountMode: "amount", taxRate: 0, lineTotal: 5900 }],
        taxableAmount: 5900,
        totalAmount: 5900,
        markedFullyPaid: false,
        status: "overdue",
      },
    ] as any);

    // Trailing order volume ₹1,00,000 vs current 30d ₹50,000 => orderDropRatio = 0.50 (-10.00)
    await SaleOrder.create([
      {
        tenantId: T,
        partyId: seedParty._id,
        header: { name: "SO-CRT-OLD", dateOrder: d(45) },
        orderLines: [{ name: "Lot", productQty: 10, priceUnit: 10000, taxIds: [], discount: 0, priceSubtotal: 100000 }],
        totals: { amountUntaxed: 100000, amountTax: 0, amountTotal: 100000 },
        status: "confirmed",
      },
      {
        tenantId: T,
        partyId: seedParty._id,
        header: { name: "SO-CRT-NOW", dateOrder: d(10) },
        orderLines: [{ name: "Lot", productQty: 5, priceUnit: 10000, taxIds: [], discount: 0, priceSubtotal: 50000 }],
        totals: { amountUntaxed: 50000, amountTax: 0, amountTotal: 50000 },
        status: "confirmed",
      },
    ] as any);

    // One open P2 case (-15.00) + recent activity in past 30 days (0 contact penalty)
    const caseRes = await createDocument({
      tenantId: T,
      docType: "crm.case",
      data: {
        partyId: seedParty._id,
        account_id: linked.account._id,
        owner_id: new mongoose.Types.ObjectId(adminId),
        case_number: "CASE-CRT-1",
        title: "GST invoice clarification",
        severity: "Medium",
        createdBy: new mongoose.Types.ObjectId(adminId),
      },
      actor: { kind: "user", id: adminId, name: "CRM Admin", role: "admin" },
    });
    await transition({
      tenantId: T,
      docType: "crm.case",
      docId: String(caseRes.doc._id),
      action: "triage",
      idempotencyKey: "crm-case1-triage",
      actor: { kind: "user", id: adminId, role: "admin" },
    });

    await CrmActivity.create({
      tenantId: T,
      type: "Call",
      subject: "Monthly check-in",
      performed_by_id: new mongoose.Types.ObjectId(adminId),
      activity_date: d(5),
      linked_account_id: linked.account._id,
      createdBy: new mongoose.Types.ObjectId(adminId),
    });

    const pRes = await postHealth(
      new NextRequest("http://localhost/api/v2/crm/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partyId: String(seedParty._id), asOf: asOf.toISOString() }),
      }),
    );
    expect(pRes.status).toBe(200);

    const gRes = await getHealth(new NextRequest(`http://localhost/api/v2/crm/health?partyId=${seedParty._id}`));
    const gJson = await gRes.json();
    expect(gJson.items).toHaveLength(1);
    expect(gJson.items[0].score).toBe(68.25);
    expect(gJson.items[0].risk).toBe("medium");
    expect(gJson.items[0].drivers.map((x: any) => x.penalty)).toEqual([-3, -3.75, -10, -15]);

    // Resolve P2 case => 83.25 low risk
    await transition({
      tenantId: T,
      docType: "crm.case",
      docId: String(caseRes.doc._id),
      action: "resolve",
      idempotencyKey: "crm-case1-resolve",
      actor: { kind: "user", id: adminId, role: "admin" },
    });
    await postHealth(
      new NextRequest("http://localhost/api/v2/crm/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partyId: String(seedParty._id), asOf: asOf.toISOString() }),
      }),
    );
    const g2 = await (await getHealth(new NextRequest(`http://localhost/api/v2/crm/health?partyId=${seedParty._id}`))).json();
    expect(g2.items[0].score).toBe(83.25);
    expect(g2.items[0].risk).toBe("low");

    const v360 = await (await getParty360(new NextRequest(`http://localhost/api/v2/parties/${seedParty._id}/360`), {
      params: Promise.resolve({ id: String(seedParty._id) }),
    })).json();
    expect(v360.success).toBe(true);
    expect(v360.data.summary.openArMinor).toBe(590000);
    expect(v360.data.sections.invoices).toHaveLength(2);
    expect(v360.data.sections.cases).toHaveLength(1);
  });

  it("CRM-03..08: idempotent inbound + SLA pause/resume, Contract -> Subscription, CRM agents + evals, and CM1..CM6 migration", async () => {
    mockAdminSession();
    const actor = { kind: "user" as const, id: adminId, name: "CRM Admin", role: "admin" };

    // CRM-03: Idempotent inbound WhatsApp referencing INV-CRT-002 + auto service-triage
    const inboundBody = {
      channel: "whatsapp",
      senderName: "Coastal Retail Traders",
      gstin: "27AAPFU0939F1ZV",
      subject: "Wrong charge on INV-CRT-002",
      body: "Hi, please check wrong charge on invoice INV-CRT-002.",
      externalThreadId: "wa-thread-001",
    };
    const r1 = await postInbound(
      new NextRequest("http://localhost/api/v2/crm/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(inboundBody),
      }),
    );
    expect(r1.status).toBe(201);
    const j1 = await r1.json();
    expect(j1.deduplicated).toBe(false);
    expect(j1.crmCase.invoiceId).toBeDefined();
    expect(j1.triage.category).toBe("billing");

    const r2 = await postInbound(
      new NextRequest("http://localhost/api/v2/crm/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(inboundBody),
      }),
    );
    expect(r2.status).toBe(200);
    expect((await r2.json()).deduplicated).toBe(true);

    // Kernel SLA pause/resume on inbound case
    const caseId = String(j1.crmCase._id);
    await transition({ tenantId: T, docType: "crm.case", docId: caseId, action: "triage", idempotencyKey: "crm-case2-triage", actor });
    await transition({ tenantId: T, docType: "crm.case", docId: caseId, action: "wait_customer", idempotencyKey: "crm-case2-wait", actor });
    const pausedCase = await CrmCase.findById(caseId).lean<any>();
    expect(pausedCase.status).toBe("Waiting on Customer");
    expect(pausedCase.lastPausedAt).toBeDefined();
    await transition({ tenantId: T, docType: "crm.case", docId: caseId, action: "resume_work", idempotencyKey: "crm-case2-resume", actor });
    const resumedCase = await CrmCase.findById(caseId).lean<any>();
    expect(resumedCase.status).toBe("In Progress");
    expect(resumedCase.lastPausedAt).toBeNull();

    // CRM-06 & CRM-07: Contract -> Subscription + stalled deal-coach + renewal-manager alert
    const acct = await CrmAccount.findOne({ tenantId: T }).lean<any>();
    const contract = await CrmContract.create({
      tenantId: T,
      account_id: acct._id,
      partyId: acct.partyId,
      owner_id: new mongoose.Types.ObjectId(adminId),
      contract_number: "CTR-CRT-01",
      status: "Draft",
      start_date: new Date("2026-12-01"),
      end_date: new Date(Date.now() + 20 * 86_400_000),
      contract_value: 120000,
      billing_frequency: "Annual",
      createdBy: new mongoose.Types.ObjectId(adminId),
    });

    await transition({ tenantId: T, docType: "crm.contract", docId: String(contract._id), action: "submit_signature", idempotencyKey: "crm-ctr-sig", actor });
    await transition({ tenantId: T, docType: "crm.contract", docId: String(contract._id), action: "activate", idempotencyKey: "crm-ctr-act", actor });

    const actRes = await postActivateSub(
      new NextRequest(`http://localhost/api/v2/crm/contracts/${contract._id}/activate-subscription`, { method: "POST" }),
      { params: Promise.resolve({ id: String(contract._id) }) },
    );
    expect(actRes.status).toBe(200);
    const actJson = await actRes.json();
    expect(actJson.created).toBe(true);
    expect(actJson.subscription.status).toBe("active");
    expect(await AiEvent.exists({ tenantId: T, stream: "business", eventKey: "crm.contract.converted_to_subscription" })).toBeTruthy();

    const opp = await CrmOpportunity.create({
      tenantId: T,
      account_id: acct._id,
      partyId: acct.partyId,
      owner_id: new mongoose.Types.ObjectId(adminId),
      deal_name: "Expansion FY27",
      stage: "Negotiation",
      amount: 250000,
      expected_close_date: new Date("2026-01-01"),
      stage_entered_at: new Date("2026-01-01"),
      createdBy: new mongoose.Types.ObjectId(adminId),
    });
    const coach = await runDealCoachForTenant(T);
    expect(coach.proposalsCreated).toBeGreaterThanOrEqual(1);
    const oppAfter = await CrmOpportunity.findById(opp._id).lean<any>();
    expect(oppAfter.is_at_risk).toBe(true);
    expect(oppAfter.winProbabilityComputed).toBeGreaterThan(0);

    await PartyHealth.updateOne({ tenantId: T, partyId: acct.partyId }, { $set: { risk: "high", score: 48 } });
    const ren = await runRenewalManagerForTenant(T);
    expect(ren.alertsCreated).toBeGreaterThanOrEqual(1);
    expect(ren.renewalQuotesDrafted).toBeGreaterThanOrEqual(1);

    const evalRes = await runMockedFinanceEvalSuites([
      "EVAL-deal-coach",
      "EVAL-service-triage",
      "EVAL-renewal-manager",
    ]);
    expect(evalRes["EVAL-deal-coach"].passed).toBe(true);
    expect(evalRes["EVAL-service-triage"].passed).toBe(true);
    expect(evalRes["EVAL-renewal-manager"].passed).toBe(true);

    // CRM-08: Legacy CrmQuote -> SalesQuotation & kernel.crm.enabled
    await CrmQuote.create({
      tenantId: T,
      quote_number: "Q-CRT-99",
      opportunity_id: opp._id,
      account_id: acct._id,
      owner_id: new mongoose.Types.ObjectId(adminId),
      validity_date: new Date("2027-01-31"),
      line_items: [{ item_name: "AMC Pack", quantity: 1, unit_price: 50000, discount_percent: 0, tax_percent: 18, line_total: 59000 }],
      grand_total: 59000,
      tax_total: 9000,
      createdBy: new mongoose.Types.ObjectId(adminId),
    });

    const dry = await (await getCrmMigration(new NextRequest("http://localhost/api/v2/crm/migration"))).json();
    expect(dry.report.dryRun).toBe(true);
    expect(dry.report.steps.cm2_quotesMirroredToSales).toBe(1);
    expect(dry.report.steps.cm5_kernelEnabled).toBe(false);

    const applied = await (
      await postCrmMigration(
        new NextRequest("http://localhost/api/v2/crm/migration", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ apply: true }),
        }),
      )
    ).json();
    expect(applied.report.steps.cm5_kernelEnabled).toBe(true);
    expect(await SalesQuotation.exists({ tenantId: T, quoteNumber: "Q-CRT-99" })).toBeTruthy();
  });
});
