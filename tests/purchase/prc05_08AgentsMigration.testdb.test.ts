import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { PlatformApprovalPolicy } from "@/models/platform/ApprovalPolicy";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { seedPackAccountRoles, setRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, transition } from "@/lib/kernel";
import { JOB_REGISTRY } from "@/lib/platform/scheduler/registry";
import { computeStatutoryMsmeDueDate } from "@/lib/purchase/scorecard";
import {
  detectSplitPoClusters,
  pickBestSupplier,
  runBuyerAgentForTenant,
  runSpendAuditorForTenant,
} from "@/lib/purchase/procurementAgents";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

let connectDB: typeof import("@/lib/db").default;
let auth: typeof import("@/auth").auth;
let landedCostsPOST: typeof import("@/app/api/v2/inventory/landed-costs/route").POST;
let msmeGET: typeof import("@/app/api/v2/purchase/msme-dues/route").GET;
let scorecardGET: typeof import("@/app/api/v2/purchase/suppliers/[partyId]/scorecard/route").GET;
let migGET: typeof import("@/app/api/v2/purchase/migration/route").GET;
let migPOST: typeof import("@/app/api/v2/purchase/migration/route").POST;
let decidePOST: typeof import("@/app/api/v2/proposals/[id]/decide/route").POST;

describe("PRC-06..07 pure ranking, split-PO detection, MSME statutory dates & evals", () => {
  it("pickBestSupplier optimizes across price, OTIF, rejects, lead time & MSME preference", () => {
    const pick = pickBestSupplier([
      { partyId: "cheap-unreliable", unitPriceMinor: 295_00, otifPct: 40, rejectPct: 10, avgLeadTimeDays: 25 },
      { partyId: "best-overall", unitPriceMinor: 300_00, otifPct: 99, rejectPct: 0, avgLeadTimeDays: 3 },
    ]);
    expect(pick?.partyId).toBe("best-overall");
  });

  it("detectSplitPoClusters flags 7-day clusters summing above limit and passes EVAL-buyer / EVAL-spend-auditor", () => {
    const hits = detectSplitPoClusters([
      { id: "p1", number: "PO-1", partyId: "V1", totalMinor: 60_000_00, dateOrder: new Date("2026-10-01") },
      { id: "p2", number: "PO-2", partyId: "V1", totalMinor: 55_000_00, dateOrder: new Date("2026-10-05") },
    ]);
    expect(hits).toHaveLength(1);

    const evalRes = runMockedFinanceEvalSuites(["EVAL-buyer", "EVAL-spend-auditor"]);
    expect(evalRes["EVAL-buyer"]?.passed).toBe(true);
    expect(evalRes["EVAL-spend-auditor"]?.passed).toBe(true);
  });

  it("GT-PRC-4 computeStatutoryMsmeDueDate caps MSME due date at 45 days", () => {
    const dueAgreed45 = computeStatutoryMsmeDueDate(new Date("2026-02-01T00:00:00Z"), new Date("2026-03-18T00:00:00Z"));
    expect(dueAgreed45.toISOString().slice(0, 10)).toBe("2026-03-18");
    const cappedLong = computeStatutoryMsmeDueDate(new Date("2026-02-01T00:00:00Z"), new Date("2026-05-01T00:00:00Z"));
    expect(cappedLong.toISOString().slice(0, 10)).toBe("2026-03-18");
    const default15 = computeStatutoryMsmeDueDate(new Date("2026-02-01T00:00:00Z"), null);
    expect(default15.toISOString().slice(0, 10)).toBe("2026-02-16");
  });
});

describe.skipIf(!runDb)("Stage 7 Wave 1 Batch 7D — PRC-05..08 (27183)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    ({ default: connectDB } = await import("@/lib/db"));
    await import("@/lib/dbModels");
    ({ auth } = await import("@/auth"));
    ({ POST: landedCostsPOST } = await import("@/app/api/v2/inventory/landed-costs/route"));
    ({ GET: msmeGET } = await import("@/app/api/v2/purchase/msme-dues/route"));
    ({ GET: scorecardGET } = await import("@/app/api/v2/purchase/suppliers/[partyId]/scorecard/route"));
    ({ GET: migGET, POST: migPOST } = await import("@/app/api/v2/purchase/migration/route"));
    ({ POST: decidePOST } = await import("@/app/api/v2/proposals/[id]/decide/route"));
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  async function setupTenant(suffix: string, opts: { procEnabled?: boolean } = {}) {
    const T = `t-prc7d-${suffix}-${newOid().toString()}`;
    const adminId = String(newOid());
    const buyerId = String(newOid());

    await Organization.create({
      name: `Proc7D ${suffix}`,
      subdomain: T,
      ownerUserId: adminId,
      settings: {
        country: "IN",
        timezone: "Asia/Kolkata",
        ledger: { v2: { reports: true }, guardMode: "enforce" },
        kernel: { inventory: { enabled: true }, procurement: { enabled: opts.procEnabled ?? true } },
      },
    });
    await applyStartingChart({ tenantId: T, createdBy: adminId, rows: inStartingChart(["manufacturing"]) });
    await seedPackAccountRoles(T, { userId: adminId });

    const invAcc = await Account.findOne({ tenantId: T, accountClass: "inventory" }).lean<any>();
    const cogsAcc = await Account.findOne({ tenantId: T, accountClass: "material_cost" }).lean<any>();
    const grniAcc = await Account.findOne({ tenantId: T, accountClass: "accrued_expense" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    await setRoleAccount(T, "inventory", String(invAcc._id), { userId: adminId });
    await setRoleAccount(T, "cogs", String(cogsAcc._id), { userId: adminId });
    await setRoleAccount(T, "grni", String(grniAcc._id), { userId: adminId });

    const { warehouseId, byKind } = await ensureDefaultLocations(T, undefined, adminId);
    const buyer = { kind: "user" as const, id: buyerId, role: "procurement", name: "Buyer" };
    const admin = { kind: "user" as const, id: adminId, role: "admin", name: "Admin" };
    return { T, adminId, buyerId, buyer, admin, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc };
  }

  it("PRC-05 & PRC-06 (GT-PRC-4): PO landed cost allocation via poId keeps INV-GL exact; scorecard & MSME 43B(h) dues report accurate", async () => {
    const { T, adminId, buyer, admin, warehouseId, byKind, invAcc, cogsAcc, grniAcc, revAcc } = await setupTenant("lcmsme");

    const party = await Party.create({
      tenantId: T,
      kind: "company",
      legalName: "Micro Precision Alloys LLP",
      displayName: "Micro Precision Alloys",
      nameNorm: "micro precision alloys llp",
      msme: { udyam: "UDYAM-KA-01-0012345", category: "micro" },
    });
    await PartyRole.create({ tenantId: T, partyId: party._id, role: "vendor", status: "active" });

    const item = await ItemMaster.create({
      tenantId: T,
      code: "ALLOY-1",
      name: "Titanium Alloy Rod",
      nameNorm: "titanium alloy rod",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "8108",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    const { doc: po } = await createDocument({
      tenantId: T,
      docType: "purchase.order",
      actor: buyer,
      data: { partnerId: party._id, orderLines: [{ itemId: item._id, name: "Titanium Alloy Rod", qtyOrdered: 10, unitPriceMinor: 100_00, gstRate: 18 }] },
    });
    await transition({ tenantId: T, docType: "purchase.order", docId: String(po._id), action: "submit", actor: buyer, idempotencyKey: "lc-sub" });
    await transition({ tenantId: T, docType: "purchase.order", docId: String(po._id), action: "approve", actor: admin, idempotencyKey: "lc-app" });

    const { doc: rcpt } = await createDocument({
      tenantId: T,
      docType: "inventory.transfer",
      actor: buyer,
      data: {
        operation: "receipt",
        partyId: party._id,
        warehouseId,
        source: { type: "purchase.order", id: po._id, number: (po as any).name },
        scheduledAt: new Date("2025-10-01T10:00:00Z"),
        lines: [{ itemId: item._id, qtyDemand: 10, qtyDone: 10, fromLocationId: byKind.supplier._id, toLocationId: byKind.internal._id, unitCostMinor: 100_00 }],
      },
    });
    await transition({ tenantId: T, docType: "inventory.transfer", docId: String(rcpt._id), action: "validate", actor: buyer, idempotencyKey: "lc-val", payload: { doneAt: "2025-10-01T10:00:00Z" } });

    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);

    // PRC-05: apply landed cost directly using `poId`
    const lcRes = await landedCostsPOST(
      makeRequest("http://localhost/api/v2/inventory/landed-costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ poId: String(po._id), clearingAccountId: String(grniAcc._id), totalMinor: 200_00, method: "value", date: "2025-10-02T10:00:00Z" }),
      }) as any,
    );
    expect(lcRes.status).toBe(201);
    const invCheck = await checkExtendedInvariants(T);
    expect(invCheck.inv8.ok).toBe(true);
    expect(invCheck.inv8.diffMinor).toBe(0);

    // GT-PRC-4: Unpaid micro-enterprise bill dated 1 Feb 2026 (45d due 18 Mar), still unpaid 31 Mar 2026
    await Invoice.create({
      tenantId: T,
      name: "BILL/MSME/2026-1",
      partnerId: party._id,
      vendorId: party._id,
      invoiceDate: new Date("2026-02-01T00:00:00Z"),
      dueDate: new Date("2026-03-18T00:00:00Z"),
      state: DOCUMENT_STATUS.POSTED,
      moveType: "in_invoice",
      currencyId: "INR",
      amountUntaxed: 200000,
      amountTax: 0,
      amountTotal: 200000,
      amountResidual: 200000,
    });

    const msmeRes = await msmeGET(makeRequest("http://localhost/api/v2/purchase/msme-dues?asOf=2026-03-31T00:00:00Z") as any);
    expect(msmeRes.status).toBe(200);
    const msmeBody = await msmeRes.json();
    expect(msmeBody.report.count).toBe(1);
    expect(msmeBody.report.rows[0].disallowed43Bh).toBe(true);
    expect(msmeBody.report.total43BhDisallowedMinor).toBe(20_000_000);

    const scRes = await scorecardGET(
      makeRequest(`http://localhost/api/v2/purchase/suppliers/${String(party._id)}/scorecard`) as any,
      { params: Promise.resolve({ partyId: String(party._id) }) },
    );
    expect(scRes.status).toBe(200);
    const scBody = await scRes.json();
    expect(scBody.scorecard.msme.category).toBe("micro");
    expect(scBody.scorecard.scorecard.otifPct).toBe(100);
  });

  it("PRC-07: buyer agent proposes PO & overdue follow-up; spend-auditor detects split-PO & maverick spend", async () => {
    const { T, adminId, buyer, admin, warehouseId, invAcc, cogsAcc, revAcc } = await setupTenant("agents");
    expect(JOB_REGISTRY.some((j) => j.jobId === "procurement-agents-sweep")).toBe(true);

    const vendor = await Vendor.create({ tenantId: T, name: "Fasteners India", category: "hardware", contactEmail: "dispatch@fasteners.example.com", createdBy: newOid() });
    const item = await ItemMaster.create({
      tenantId: T,
      code: "BOLT-M8",
      name: "M8 Stainless Bolt",
      nameNorm: "m8 stainless bolt",
      kind: "stock",
      uom: { base: "PCS", conversions: [] },
      valuation: "moving_average",
      hsnSac: "7318",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      status: "active",
    });

    // Approved requisition waiting for buyer PO proposal
    const { doc: req } = await createDocument({
      tenantId: T,
      docType: "purchase.requisition",
      actor: buyer,
      data: { source: "user", lines: [{ itemId: item._id, description: "M8 Stainless Bolt", qty: 50, uom: "PCS", estUnitPriceMinor: 20_00 }] },
    });
    await transition({ tenantId: T, docType: "purchase.requisition", docId: String(req._id), action: "submit", actor: buyer, idempotencyKey: "ag-req-sub" });
    await transition({ tenantId: T, docType: "purchase.requisition", docId: String(req._id), action: "approve", actor: admin, idempotencyKey: "ag-req-app" });

    // Overdue PO + 2 split POs under ₹1,00,000 in 4 days totaling ₹1,15,000
    await PurchaseOrder.create([
      {
        tenantId: T,
        name: "PO/SPLIT/001",
        partnerId: vendor._id,
        partyId: vendor._id,
        shipToWarehouseId: warehouseId,
        dateOrder: new Date("2026-10-12T00:00:00Z"),
        expectedDeliveryDate: new Date("2026-10-13T00:00:00Z"), // overdue as of Oct 18
        status: DOCUMENT_STATUS.APPROVED,
        orderLines: [{ productId: item._id, itemId: item._id, name: "M8 Bolt", productQty: 100, priceUnit: 600, priceSubtotal: 60000, receivedQty: 0, billedQty: 0, taxIds: [] }],
        totals: { amountUntaxed: 60000, amountTax: 0, amountTotal: 60000, taxableMinor: 60_000_00, taxMinor: 0, totalMinor: 60_000_00 },
        createdBy: newOid(),
      },
      {
        tenantId: T,
        name: "PO/SPLIT/002",
        partnerId: vendor._id,
        partyId: vendor._id,
        dateOrder: new Date("2026-10-13T00:00:00Z"),
        status: DOCUMENT_STATUS.APPROVED,
        orderLines: [{ productId: item._id, itemId: item._id, name: "M8 Bolt", productQty: 100, priceUnit: 550, priceSubtotal: 55000, receivedQty: 0, billedQty: 0, taxIds: [] }],
        totals: { amountUntaxed: 55000, amountTax: 0, amountTotal: 55000, taxableMinor: 55_000_00, taxMinor: 0, totalMinor: 55_000_00 },
        createdBy: newOid(),
      },
    ]);

    // Maverick bill with NO PO referencing contracted item M8 Bolt
    await Invoice.create({
      tenantId: T,
      name: "BILL/MAV/1",
      partnerId: vendor._id,
      vendorId: vendor._id,
      invoiceDate: new Date("2026-10-15"),
      dueDate: new Date("2026-11-14"),
      state: DOCUMENT_STATUS.POSTED,
      moveType: "in_invoice",
      currencyId: "INR",
      invoiceLines: [{ productId: item._id, name: "M8 Bolt unapproved", quantity: 10, priceUnit: 25, priceSubtotal: 250, taxIds: [] }],
      amountUntaxed: 250,
      amountTax: 0,
      amountTotal: 250,
    });

    const buyerRes = await runBuyerAgentForTenant(T, { now: new Date("2026-10-18T00:00:00Z") });
    expect(buyerRes.poProposalsCreated).toBe(1);
    expect(buyerRes.followupsCreated).toBeGreaterThanOrEqual(1);

    const audRes = await runSpendAuditorForTenant(T, { now: new Date("2026-10-18T00:00:00Z") });
    expect(audRes.splitAlertsCreated).toBe(1);
    expect(audRes.maverickAlertsCreated).toBe(1);

    // Approving buyer's create_doc proposal creates a real PurchaseOrder cleanly
    const poAlert = await AiAttentionItem.findOne({ tenantId: T, workflowId: "buyer", kind: "proposal", "subject.type": "purchase.requisition" }).lean<any>();
    expect(poAlert?.proposalId).toBeTruthy();

    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);
    const decideRes = await decidePOST(
      makeRequest(`http://localhost/api/v2/proposals/${String(poAlert.proposalId)}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }) as any,
      { params: Promise.resolve({ id: String(poAlert.proposalId) }) },
    );
    expect(decideRes.status).toBe(200);
    expect(await PurchaseOrder.countDocuments({ tenantId: T, requisitionId: req._id })).toBe(1);
  });

  it("PRC-08: PRM1..PRM4 dry-run non-mutating, backfill vendor roles & PO qty/legacy flags, enable flag & seed ₹1L policy idempotently", async () => {
    const { T, adminId, warehouseId, byKind } = await setupTenant("prm", { procEnabled: false });

    const vendor = await Vendor.create({ tenantId: T, name: "Old Glass Ltd", category: "glass", createdBy: newOid() });
    const legacyProdId = newOid();

    const oldUnlinkedPo = await PurchaseOrder.create({
      tenantId: T,
      name: "PO/LEGACY/1",
      partnerId: vendor._id,
      status: DOCUMENT_STATUS.POSTED,
      orderLines: [{ productId: legacyProdId, name: "Old Lens", productQty: 5, receivedQty: 0, billedQty: 0, priceUnit: 100, priceSubtotal: 500, taxIds: [] }],
      totals: { amountUntaxed: 500, amountTax: 0, amountTotal: 500 },
      createdBy: newOid(),
    });

    const linkedPo = await PurchaseOrder.create({
      tenantId: T,
      name: "PO/LINKED/2",
      partnerId: vendor._id,
      status: DOCUMENT_STATUS.APPROVED,
      orderLines: [{ productId: legacyProdId, name: "Linked Lens", productQty: 10, receivedQty: 0, billedQty: 0, priceUnit: 200, priceSubtotal: 2000, taxIds: [] }],
      totals: { amountUntaxed: 2000, amountTax: 0, amountTotal: 2000 },
      createdBy: newOid(),
    });

    // Done kernel transfer + bill pointing at linkedPo
    await mongoose.models.InventoryTransfer.create({
      tenantId: T,
      number: "WH/IN/MIG/1",
      operation: "receipt",
      warehouseId,
      partyId: vendor._id,
      source: { type: "purchase.order", id: linkedPo._id, number: linkedPo.name },
      state: "done",
      lines: [{ itemId: legacyProdId, qtyDemand: 10, qtyDone: 10, fromLocationId: byKind.supplier._id, toLocationId: byKind.internal._id }],
    });
    await Invoice.create({
      tenantId: T,
      name: "BILL/LINKED/2",
      partnerId: vendor._id,
      vendorId: vendor._id,
      purchaseOrderId: linkedPo._id,
      moveType: "in_invoice",
      state: DOCUMENT_STATUS.POSTED,
      invoiceLines: [{ productId: legacyProdId, name: "Linked Lens", quantity: 10, priceUnit: 200, priceSubtotal: 2000, taxIds: [] }],
      amountTotal: 2000,
    });

    vi.mocked(auth).mockResolvedValue({ user: { id: adminId, tenantId: T, role: "admin" } } as any);

    // 1) Dry run writes nothing
    const dryRes = await migGET(makeRequest("http://localhost/api/v2/purchase/migration") as any);
    expect(dryRes.status).toBe(200);
    const dryReport = (await dryRes.json()).report;
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.steps.prm1_vendorRolesAddedOrVerified).toBe(1);
    expect(dryReport.steps.prm2_posRecomputed).toBe(1);
    expect(dryReport.steps.prm2_posMarkedLegacy).toBe(1);
    expect(dryReport.steps.prm3_kernelEnabled).toBe(false);
    expect(dryReport.steps.prm4_approvalPolicySeeded).toBe(false);

    // 2) Apply PRM1..PRM4
    const applyRes = await migPOST(
      makeRequest("http://localhost/api/v2/purchase/migration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apply: true }),
      }) as any,
    );
    expect(applyRes.status).toBe(200);
    const appReport = (await applyRes.json()).report;
    expect(appReport.steps.prm1_vendorRolesAddedOrVerified).toBe(1);
    expect(appReport.steps.prm2_posRecomputed).toBe(1);
    expect(appReport.steps.prm2_posMarkedLegacy).toBe(1);
    expect(appReport.steps.prm3_kernelEnabled).toBe(true);
    expect(appReport.steps.prm4_approvalPolicySeeded).toBe(true);

    expect(await PartyRole.countDocuments({ tenantId: T, partyId: vendor._id, role: "vendor" })).toBe(1);
    expect((await PurchaseOrder.findById(oldUnlinkedPo._id).lean<any>()).legacy).toBe(true);
    const linkedReloaded = await PurchaseOrder.findById(linkedPo._id).lean<any>();
    expect(linkedReloaded.orderLines[0].receivedQty).toBe(10);
    expect(linkedReloaded.orderLines[0].billedQty).toBe(10);

    const policy = await PlatformApprovalPolicy.findOne({ tenantId: T, key: "purchase.order.above_1l" }).lean<any>();
    expect(policy.enabled).toBe(true);
    expect((await Organization.findOne({ subdomain: T }).lean<any>()).settings.kernel.procurement.enabled).toBe(true);
  });
});

