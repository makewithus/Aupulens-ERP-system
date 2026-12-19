import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const mockAuthState = vi.hoisted(() => ({
  user: { id: "", tenantId: "", role: "admin", name: "Test Admin" },
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: mockAuthState.user })),
}));

const run = process.env.QA_RUN_DB_TESTS === "1";

const newOid = () => new mongoose.Types.ObjectId();

function makeReq(url: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  return new NextRequest(url, {
    method: opts.method ?? "GET",
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

describe.skipIf(!run)("F41 Wave 1 S0/S1 blockers", () => {
  let connectDB: typeof import("@/lib/db").default;
  let Organization: typeof import("@/models/admin/Organization").default;
  let Invoice: typeof import("@/models/finance/Invoice").default;
  let JournalEntry: typeof import("@/models/finance/JournalEntry").default;
  let Warehouse: typeof import("@/models/inventory/Warehouse").default;
  let Stock: typeof import("@/models/inventory/Stock").default;
  let ItemMaster: typeof import("@/models/shared/ItemMaster").default;
  let Party: typeof import("@/models/shared/Party").default;
  let PartyRole: typeof import("@/models/shared/PartyRole").default;
  let Customer: typeof import("@/models/sales/Customer").default;
  let Subscription: typeof import("@/models/sales/Subscription").default;
  let RevenueSchedule: typeof import("@/models/sales/RevenueSchedule").default;
  let DeliveryChallan: typeof import("@/models/sales/DeliveryChallan").default;
  let InventoryTransfer: typeof import("@/models/inventory/InventoryTransfer").default;
  let ValuationLayer: typeof import("@/models/inventory/ValuationLayer").default;
  let PlatformApprovalPolicy: typeof import("@/models/platform/ApprovalPolicy").PlatformApprovalPolicy;
  let DocumentAudit: typeof import("@/models/shared/DocumentAudit").default;
  let ensureChartOfAccounts: typeof import("@/lib/accounting/coa-seeder").ensureChartOfAccounts;
  let ensureDefaultPostingRules: typeof import("@/lib/accounting/seedPostingRules").ensureDefaultPostingRules;
  let getRoleAccount: typeof import("@/lib/accounting/accountRoles").getRoleAccount;
  let checkExtendedInvariants: typeof import("@/lib/accounting/invariants").checkExtendedInvariants;
  let ensureDefaultLocations: typeof import("@/lib/inventory/locations").ensureDefaultLocations;
  let createDocument: typeof import("@/lib/kernel").createDocument;
  let transition: typeof import("@/lib/kernel").transition;
  let applyLandedCost: typeof import("@/lib/inventory/landedCost").applyLandedCost;
  let runInventoryMigration: typeof import("@/lib/inventory/migration").runInventoryMigration;
  let approveMatchedVendorBill: typeof import("@/lib/purchase/threeWayMatch").approveMatchedVendorBill;
  let issueSubscriptionInvoice: typeof import("@/lib/sales/subscriptions").issueSubscriptionInvoice;
  let runRevenueRecognitionForTenant: typeof import("@/lib/sales/subscriptions").runRevenueRecognitionForTenant;
  let invoiceDeliveredSaleOrder: typeof import("@/lib/sales/salesEngine").invoiceDeliveredSaleOrder;
  let runSalesMigration: typeof import("@/lib/sales/migration").runSalesMigration;
  let docsTypePOST: typeof import("@/app/api/v2/docs/[type]/route").POST;
  let docsActionPOST: typeof import("@/app/api/v2/docs/[type]/[id]/actions/[action]/route").POST;

  beforeAll(async () => {
    ({ default: connectDB } = await import("@/lib/db"));
    await connectDB();
    await import("@/lib/dbModels");
    ({ default: Organization } = await import("@/models/admin/Organization"));
    ({ default: Invoice } = await import("@/models/finance/Invoice"));
    ({ default: JournalEntry } = await import("@/models/finance/JournalEntry"));
    ({ default: Warehouse } = await import("@/models/inventory/Warehouse"));
    ({ default: Stock } = await import("@/models/inventory/Stock"));
    ({ default: ItemMaster } = await import("@/models/shared/ItemMaster"));
    ({ default: Party } = await import("@/models/shared/Party"));
    ({ default: PartyRole } = await import("@/models/shared/PartyRole"));
    ({ default: Customer } = await import("@/models/sales/Customer"));
    ({ default: Subscription } = await import("@/models/sales/Subscription"));
    ({ default: RevenueSchedule } = await import("@/models/sales/RevenueSchedule"));
    ({ default: DeliveryChallan } = await import("@/models/sales/DeliveryChallan"));
    ({ default: InventoryTransfer } = await import("@/models/inventory/InventoryTransfer"));
    ({ default: ValuationLayer } = await import("@/models/inventory/ValuationLayer"));
    ({ PlatformApprovalPolicy } = await import("@/models/platform/ApprovalPolicy"));
    ({ default: DocumentAudit } = await import("@/models/shared/DocumentAudit"));
    ({ ensureChartOfAccounts } = await import("@/lib/accounting/coa-seeder"));
    ({ ensureDefaultPostingRules } = await import("@/lib/accounting/seedPostingRules"));
    ({ getRoleAccount } = await import("@/lib/accounting/accountRoles"));
    ({ checkExtendedInvariants } = await import("@/lib/accounting/invariants"));
    ({ ensureDefaultLocations } = await import("@/lib/inventory/locations"));
    ({ createDocument, transition } = await import("@/lib/kernel"));
    ({ applyLandedCost } = await import("@/lib/inventory/landedCost"));
    ({ runInventoryMigration } = await import("@/lib/inventory/migration"));
    ({ approveMatchedVendorBill } = await import("@/lib/purchase/threeWayMatch"));
    ({ issueSubscriptionInvoice, runRevenueRecognitionForTenant } = await import("@/lib/sales/subscriptions"));
    ({ invoiceDeliveredSaleOrder } = await import("@/lib/sales/salesEngine"));
    ({ runSalesMigration } = await import("@/lib/sales/migration"));
    ({ POST: docsTypePOST } = await import("@/app/api/v2/docs/[type]/route"));
    ({ POST: docsActionPOST } = await import("@/app/api/v2/docs/[type]/[id]/actions/[action]/route"));
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
  });

  async function seedBase(tag: string, opts: { invEnabled?: boolean; salesEnabled?: boolean } = {}) {
    const T = `t-f41-${tag}-${Date.now()}`;
    const adminId = String(newOid());
    const otherId = String(newOid());
    await Organization.create({
      subdomain: T,
      name: `F41 ${tag}`,
      ownerUserId: new mongoose.Types.ObjectId(adminId),
      tier: "enterprise",
      isActive: true,
      subscriptionStatus: "active",
      settings: {
        state: "Karnataka",
        gstin: "29AAACA0001A1Z5",
        ledger: { guardMode: "enforce" },
        kernel: {
          inventory: { enabled: opts.invEnabled ?? true },
          sales: { enabled: opts.salesEnabled ?? true },
          procurement: { enabled: true },
        },
      },
    } as any);
    await ensureChartOfAccounts(T, adminId);
    await ensureDefaultPostingRules();
    const invAcc = await getRoleAccount(T, "inventory");
    const cogsAcc = await getRoleAccount(T, "cogs");
    const revAcc = await getRoleAccount(T, "default_revenue");
    const expAcc = await getRoleAccount(T, "default_expense");
    const suspenseAcc = await getRoleAccount(T, "suspense").catch(() => null);
    const wh = await Warehouse.create({
      tenantId: T,
      warehouseCode: "WH-1",
      name: "Main",
      status: "active",
      createdBy: new mongoose.Types.ObjectId(adminId),
    } as any);
    const locs = await ensureDefaultLocations(T, String(wh._id), adminId);
    const item = await ItemMaster.create({
      tenantId: T,
      code: "ITEM-1",
      name: "Optical Blank",
      nameNorm: "optical blank",
      kind: "stock",
      uom: { base: "PCS" },
      valuation: "moving_average",
      standardCostMinor: 100_00,
      allowNegativeStock: true,
      hsnSac: "9001",
      gstRate: 18,
      accounts: { inventory: invAcc._id, cogs: cogsAcc._id, revenue: revAcc._id, price_variance: cogsAcc._id },
      source: { module: "inventory" },
    } as any);
    return {
      T,
      adminId,
      otherId,
      adminActor: { kind: "user" as const, id: adminId, role: "admin", name: "Admin" },
      otherAdmin: { kind: "user" as const, id: otherId, role: "admin", name: "Admin 2" },
      salesActor: { kind: "user" as const, id: otherId, role: "sales", name: "Sales" },
      invActor: { kind: "user" as const, id: otherId, role: "inventory", name: "Inv" },
      procActor: { kind: "user" as const, id: otherId, role: "procurement", name: "Proc" },
      invAcc,
      cogsAcc,
      revAcc,
      expAcc,
      suspenseAcc,
      wh,
      locs,
      item,
    };
  }

  it("S0 #1 & S1 #2: blocks inventory.transfer flag-off/sales/custom-offset, mfg_issue, and mismatched locations", async () => {
    const off = await seedBase("flagoff", { invEnabled: false });
    mockAuthState.user = { id: off.otherId, tenantId: off.T, role: "sales", name: "Sales" };
    const flagRes = await docsTypePOST(
      makeReq("http://localhost/api/v2/docs/inventory.transfer", {
        method: "POST",
        body: { operation: "adjustment", lines: [{ itemId: String(off.item._id), qtyDone: 1, valueMinor: 100_000 }] },
      }),
      { params: Promise.resolve({ type: "inventory.transfer" }) },
    );
    expect(flagRes.status).toBe(403);
    expect((await flagRes.json()).code).toBe("MODULE_DISABLED");

    const on = await seedBase("auth", { invEnabled: true });
    mockAuthState.user = { id: on.otherId, tenantId: on.T, role: "sales", name: "Sales" };
    const salesRes = await docsTypePOST(
      makeReq("http://localhost/api/v2/docs/inventory.transfer", {
        method: "POST",
        body: { operation: "adjustment", lines: [{ itemId: String(on.item._id), qtyDone: 1 }] },
      }),
      { params: Promise.resolve({ type: "inventory.transfer" }) },
    );
    expect(salesRes.status).toBe(403);

    await expect(
      createDocument({
        tenantId: on.T,
        docType: "inventory.transfer",
        actor: on.invActor,
        data: {
          operation: "adjustment",
          warehouseId: String(on.wh._id),
          lines: [{ itemId: String(on.item._id), qtyDone: 1, offsetAccountId: String(on.expAcc._id) }],
        },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const { doc: rcpt } = await createDocument({
      tenantId: on.T,
      docType: "inventory.transfer",
      actor: on.adminActor,
      data: {
        operation: "receipt",
        warehouseId: String(on.wh._id),
        lines: [{ itemId: String(on.item._id), qtyDemand: 1, qtyDone: 1, unitCostMinor: 100_00 }],
      },
    });
    mockAuthState.user = { id: on.otherId, tenantId: on.T, role: "sales", name: "Sales" };
    const actRes = await docsActionPOST(
      makeReq(`http://localhost/api/v2/docs/inventory.transfer/${rcpt._id}/actions/validate`, {
        method: "POST",
        headers: { "idempotency-key": "sales-val-1" },
      }),
      { params: Promise.resolve({ type: "inventory.transfer", id: String(rcpt._id), action: "validate" }) },
    );
    expect(actRes.status).toBe(403);

    const { doc: badLoc } = await createDocument({
      tenantId: on.T,
      docType: "inventory.transfer",
      actor: on.adminActor,
      data: {
        operation: "receipt",
        warehouseId: String(on.wh._id),
        lines: [
          {
            itemId: String(on.item._id),
            qtyDemand: 1,
            qtyDone: 1,
            fromLocationId: String(on.locs.byKind.internal._id),
            toLocationId: String(on.locs.byKind.customer._id),
          },
        ],
      },
    });
    await expect(
      transition({ tenantId: on.T, docType: "inventory.transfer", docId: String(badLoc._id), action: "validate", actor: on.adminActor, idempotencyKey: "badloc" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const { doc: mfg } = await createDocument({
      tenantId: on.T,
      docType: "inventory.transfer",
      actor: on.adminActor,
      data: { operation: "mfg_issue", warehouseId: String(on.wh._id), lines: [{ itemId: String(on.item._id), qtyDemand: 1, qtyDone: 1 }] },
    });
    await expect(
      transition({ tenantId: on.T, docType: "inventory.transfer", docId: String(mfg._id), action: "validate", actor: on.adminActor, idempotencyKey: "mfgblk" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  }, 60_000);

  it("S1 #3, #4, #5: negative stock keeps INV-GL exact, landed cost caps per billId, IM2 defaults suspense & blocks non-zero GL", async () => {
    const s = await seedBase("invval");
    const negProd = await (await import("@/models/inventory/Product")).default.create({
      tenantId: s.T,
      header: { name: "Neg Stock Blank" },
      tab_general_information: { type: "consu", standard_price: 100 },
      allowNegativeStock: true,
      createdBy: newOid(),
    } as any);
    const { doc: del } = await createDocument({
      tenantId: s.T,
      docType: "inventory.transfer",
      actor: s.adminActor,
      data: { operation: "delivery", warehouseId: String(s.wh._id), lines: [{ itemId: String(negProd._id), qtyDemand: 2, qtyDone: 2 }] },
    });
    await transition({ tenantId: s.T, docType: "inventory.transfer", docId: String(del._id), action: "validate", actor: s.adminActor, idempotencyKey: "neg-del" });
    const negLayers = await ValuationLayer.find({ tenantId: s.T, qtyRemaining: { $lt: 0 } }).lean();
    expect(negLayers.length).toBe(1);
    const inv8 = (await checkExtendedInvariants(s.T)).inv8;
    expect(inv8.ok).toBe(true);
    expect(inv8.diffMinor).toBe(0);

    // Landed cost cap per billId
    const { doc: rcpt } = await createDocument({
      tenantId: s.T,
      docType: "inventory.transfer",
      actor: s.adminActor,
      data: { operation: "receipt", warehouseId: String(s.wh._id), lines: [{ itemId: String(s.item._id), qtyDemand: 5, qtyDone: 5, unitCostMinor: 100_00 }] },
    });
    await transition({ tenantId: s.T, docType: "inventory.transfer", docId: String(rcpt._id), action: "validate", actor: s.adminActor, idempotencyKey: "lc-rcpt" });
    const bill = await Invoice.create({
      tenantId: s.T,
      moveType: "in_invoice",
      state: "posted",
      name: "FREIGHT-1",
      partnerId: newOid(),
      invoiceDate: new Date("2026-10-01"),
      amountUntaxed: 100,
      amountTax: 0,
      amountTotal: 100,
      invoiceLines: [{ name: "Freight", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: s.expAcc._id, taxIds: [] }],
      createdBy: newOid(),
    } as any);
    await applyLandedCost({ tenantId: s.T, transferIds: [String(rcpt._id)], billId: String(bill._id), clearingAccountId: String(s.expAcc._id), method: "qty", totalMinor: 100_00, actor: s.adminActor });
    await expect(
      applyLandedCost({ tenantId: s.T, transferIds: [String(rcpt._id)], billId: String(bill._id), clearingAccountId: String(s.expAcc._id), method: "qty", totalMinor: 100_00, actor: s.adminActor }),
    ).rejects.toMatchObject({ status: 409, code: "LANDED_COST_EXCEEDS_BILL" });

    // IM2 dry run picks suspense (never inventory_change) and refuses non-zero legacy Inventory GL
    const prod = await (await import("@/models/inventory/Product")).default.create({
      tenantId: s.T,
      header: { name: "Legacy Item" },
      tab_general_information: { type: "consu", standard_price: 50 },
      createdBy: newOid(),
    } as any);
    await Stock.create({ tenantId: s.T, product: prod._id, quantity: 3, type: "in", reference: "OLD", warehouse: s.wh.name } as any);
    const dry = await runInventoryMigration({ tenantId: s.T, actor: s.adminActor, apply: false });
    if (s.suspenseAcc) expect(dry.clearingAccountId).toBe(String(s.suspenseAcc._id));
    expect(dry.existingInventoryGlMinor).not.toBe(0);
    await expect(runInventoryMigration({ tenantId: s.T, actor: s.adminActor, apply: true })).rejects.toThrow(/non-zero legacy balance/i);
  }, 60_000);

  it("S1 #10: vendor bill creator SoD, PO approve roles, and PRM4 >= 1L second-approver policy", async () => {
    const s = await seedBase("proc");
    const party = await Party.create({
      tenantId: s.T,
      kind: "company",
      legalName: "Vendor Co",
      displayName: "Vendor Co",
      nameNorm: "vendor co",
      source: { module: "purchase" },
    } as any);
    await PartyRole.create({ tenantId: s.T, partyId: party._id, role: "vendor", status: "active" });

    const bill = await Invoice.create({
      tenantId: s.T,
      moveType: "in_invoice",
      state: "draft",
      name: "BILL-SOD-1",
      partnerId: party._id,
      vendorId: party._id,
      invoiceDate: new Date("2026-10-01"),
      amountUntaxed: 100,
      amountTax: 0,
      amountTotal: 100,
      invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100, accountId: s.expAcc._id, taxIds: [] }],
      createdBy: new mongoose.Types.ObjectId(s.adminId),
    } as any);
    await expect(
      approveMatchedVendorBill({ tenantId: s.T, billId: String(bill._id), actor: s.adminActor }),
    ).rejects.toMatchObject({ status: 403, code: "SOD_VIOLATION" });

    await PlatformApprovalPolicy.create({
      tenantId: s.T,
      key: "purchase.order.above_1l",
      name: "PO >= 1L",
      docType: "purchase.order",
      enabled: true,
      version: 1,
      createdBy: new mongoose.Types.ObjectId(s.adminId),
      levels: [{ level: 1, approvers: { role: "admin" }, quorum: 1, label: "2nd" }],
    } as any);

    const { doc: po } = await createDocument({
      tenantId: s.T,
      docType: "purchase.order",
      actor: s.procActor,
      data: { partnerId: String(party._id), orderLines: [{ productId: s.item._id, name: "Optical Blank", productQty: 1000, priceUnit: 150 }] },
    });
    await transition({ tenantId: s.T, docType: "purchase.order", docId: String(po._id), action: "submit", actor: s.procActor, idempotencyKey: "po-sub-1" });
    await expect(
      transition({ tenantId: s.T, docType: "purchase.order", docId: String(po._id), action: "approve", actor: s.procActor, idempotencyKey: "po-app-proc" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      transition({ tenantId: s.T, docType: "purchase.order", docId: String(po._id), action: "approve", actor: s.adminActor, idempotencyKey: "po-app-1l" }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED" });
  }, 60_000);

  it("S1 #6, #7, #8, #9, #11: point_in_time sub, S-03 delivery release, LUT checks, credit hold SoD, and SM3 kernel", async () => {
    const s = await seedBase("sales");
    const party = await Party.create({
      tenantId: s.T,
      kind: "company",
      legalName: "Domestic Co",
      displayName: "Domestic Co",
      nameNorm: "domestic co",
      gstins: [{ gstin: "29AAACB0002B1Z2", stateCode: "29", status: "active" }],
      source: { module: "sales" },
    } as any);
    await PartyRole.create({ tenantId: s.T, partyId: party._id, role: "customer", status: "active", terms: { currency: "INR", creditLimitMinor: 100_00 } });
    const cust = await Customer.create({
      tenantId: s.T,
      header: { name: "Domestic Co", displayName: "Domestic Co" },
      gstin: "29AAACB0002B1Z2",
      shipping_address: { state_name: "Karnataka" },
      createdBy: s.adminId,
    } as any);
    await Party.updateOne({ _id: party._id }, { $set: { "legacyRefs.customerIds": [String(cust._id)] } });

    // #6 point_in_time subscription creates no schedule and recognises nothing
    const sub = await Subscription.create({
      tenantId: s.T,
      customerId: cust._id,
      number: "SUB-PIT",
      profileName: "One-time setup",
      recognition: "point_in_time",
      lineItems: [{ name: "Setup", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 18, lineTotal: 1180 }],
      totalAmount: 1180,
      subTotal: 1000,
      taxAmount: 180,
      billEvery: 1,
      billEveryUnit: "months",
      status: "active",
      createdBy: s.adminId,
    } as any);
    const subRes = await issueSubscriptionInvoice({ tenantId: s.T, subscriptionId: String(sub._id), actor: s.adminActor, invoiceDate: "2026-10-01" });
    expect(subRes.schedule).toBeNull();
    expect(await RevenueSchedule.countDocuments({ tenantId: s.T })).toBe(0);
    const revRun = await runRevenueRecognitionForTenant(s.T, { asOf: new Date("2026-12-31") });
    expect(revRun.periodsRecognised).toBe(0);

    // Receive stock so we can deliver pre-billed goods (#7)
    const { doc: rcpt } = await createDocument({
      tenantId: s.T,
      docType: "inventory.transfer",
      actor: s.adminActor,
      data: { operation: "receipt", warehouseId: String(s.wh._id), lines: [{ itemId: String(s.item._id), qtyDemand: 10, qtyDone: 10, unitCostMinor: 100_00 }] },
    });
    await transition({ tenantId: s.T, docType: "inventory.transfer", docId: String(rcpt._id), action: "validate", actor: s.adminActor, idempotencyKey: "s-rcpt" });

    // #9 over-limit order -> on_hold -> block sales override & creator self-release
    const { doc: so } = await createDocument({
      tenantId: s.T,
      docType: "sales.order",
      actor: s.salesActor,
      data: {
        partyId: party._id,
        invoicePolicy: "ordered",
        lines: [{ itemId: s.item._id, name: "Optical Blank", qty: 5, unitPrice: 1000, taxRate: 18 }],
      },
    });
    await expect(
      transition({ tenantId: s.T, docType: "sales.order", docId: String(so._id), action: "confirm", actor: s.salesActor, payload: { overrideCredit: true }, idempotencyKey: "so-ovr-sales" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const held = await transition({ tenantId: s.T, docType: "sales.order", docId: String(so._id), action: "confirm", actor: s.salesActor, idempotencyKey: "so-hold" });
    expect(held.doc.status ?? held.doc.salesOrderStatus).toBe("on_hold");
    await expect(
      transition({ tenantId: s.T, docType: "sales.order", docId: String(so._id), action: "release", actor: s.salesActor, reason: "trust me", idempotencyKey: "so-rel-sales" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const released = await transition({ tenantId: s.T, docType: "sales.order", docId: String(so._id), action: "release", actor: s.adminActor, reason: "Approved limit", idempotencyKey: "so-rel-admin" });
    expect(released.doc.status ?? released.doc.salesOrderStatus).toBe("confirmed");

    // #8 LUT refuses missing lutNumber & domestic GSTIN
    await expect(
      invoiceDeliveredSaleOrder({ tenantId: s.T, orderId: String(so._id), actor: s.adminActor, invoiceDate: "2026-10-10", exportUnderLut: true }),
    ).rejects.toMatchObject({ code: "LUT_NUMBER_REQUIRED" });
    await expect(
      invoiceDeliveredSaleOrder({
        tenantId: s.T,
        orderId: String(so._id),
        actor: s.adminActor,
        invoiceDate: "2026-10-10",
        exportUnderLut: true,
        lutNumber: "LUT-123",
        lutValidTo: "2027-03-31",
      }),
    ).rejects.toMatchObject({ code: "LUT_DOMESTIC_NOT_ALLOWED" });

    // #7 pre-delivery invoice posts to customer_advance, then delivery releases it to default_revenue
    await invoiceDeliveredSaleOrder({ tenantId: s.T, orderId: String(so._id), actor: s.adminActor, invoiceDate: "2026-10-10" });
    const delId = released.doc.deliveryTransferIds[0];
    await transition({ tenantId: s.T, docType: "inventory.transfer", docId: String(delId), action: "validate", actor: s.adminActor, idempotencyKey: "so-del-val", payload: { doneAt: "2026-10-11T10:00:00Z" } });
    const revRelCount = await JournalEntry.countDocuments({ tenantId: s.T, "source.eventType": "sales.revenue.recognised" });
    expect(revRelCount).toBe(1);

    // #11 SM3 skips line without productId and writes kernel AuditEvent for valid line
    await DeliveryChallan.create([
      { tenantId: s.T, dcNumber: "DC-BAD", customer: "NoProd", items: [{ description: "Unmapped", quantity: 1, unit: "PCS" }], deliveryAddress: "BLR", status: "issued" },
      { tenantId: s.T, dcNumber: "DC-OK", customer: "Mapped", items: [{ productId: s.item._id, description: "Optical Blank", quantity: 1, unit: "PCS" }], deliveryAddress: "BLR", status: "issued" },
    ] as any);
    const mig = await runSalesMigration({ tenantId: s.T, actor: s.adminActor, apply: true });
    expect(mig.steps.sm3ChallansMigratedToDelivery).toBe(1);
    expect(mig.steps.sm3UnmappedLinesSkipped).toBe(1);
    expect(await InventoryTransfer.countDocuments({ tenantId: s.T, "source.type": "delivery_challan" })).toBe(1);
    expect(await DocumentAudit.countDocuments({ tenantId: s.T, docType: "inventory.transfer", action: "create" })).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
