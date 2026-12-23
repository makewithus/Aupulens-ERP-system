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
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import PostingRule from "@/models/finance/PostingRule";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import DocumentAudit from "@/models/shared/DocumentAudit";
import Account from "@/models/finance/Account";
import Organization from "@/models/admin/Organization";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiEvent from "@/models/ai/AiEvent";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import StockReservation from "@/models/inventory/StockReservation";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import GspCallLog from "@/models/sales/GspCallLog";
import GspConfig from "@/models/sales/GspConfig";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { checkExtendedInvariants, checkLedgerInvariants } from "@/lib/accounting/invariants";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { createDocument, transition } from "@/lib/kernel";
import { cancelSalesEinvoice, generateSalesEinvoice, invoiceDeliveredSaleOrder } from "@/lib/sales/salesEngine";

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

describe.skipIf(!run)("Stage 7 Wave 1 SAL-01..04: Sales Core, Credit+ATP, Delivery->Invoice & GSP E-Invoice", () => {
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
      StockReservation.init(),
      ValuationLayer.init(),
      StockLedgerMove.init(),
      JournalEntry.init(),
      JournalLine.init(),
      LedgerBalance.init(),
      PostingRule.init(),
      DocTransitionRecord.init(),
      DocumentAudit.init(),
      AiEvent.init(),
      SalesQuotation.init(),
      SaleOrder.init(),
      SalesInvoice.init(),
      GspCallLog.init(),
      AiAttentionItem.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 60_000);

  beforeEach(() => {
    activeUser = { id: USER_ID, tenantId: "t-sal-default", role: "admin", name: "Sales Admin" };
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  async function seedSalesTenant(
    tenantId: string,
    opts: {
      sellerState?: string;
      companyGstin?: string;
      buyerState?: string;
      customerGstin?: string;
      creditLimitMinor?: number;
      stockQty?: number;
      unitCostMajor?: number;
      itemType?: "stockable" | "service";
    } = {},
  ) {
    await Organization.create({
      subdomain: tenantId,
      name: `Tenant ${tenantId}`,
      ownerUserId: new mongoose.Types.ObjectId(USER_ID),
      tier: "enterprise",
      isActive: true,
      subscriptionStatus: "active",
      settings: {
        state: opts.sellerState ?? "Karnataka",
        gstin: opts.companyGstin ?? "29AAACA0001A1Z5",
        ledger: { guardMode: "enforce" },
        kernel: { inventory: { enabled: true }, sales: { enabled: true } },
      },
    } as any);

    // COR-24: the sandbox runs only for a company set to it on purpose.
    await GspConfig.create({ tenantId, provider: "sandbox", mode: "sandbox" });
    await ensureChartOfAccounts(tenantId, USER_ID);
    await ensureDefaultPostingRules();

    const party = await Party.create({
      tenantId,
      kind: "company",
      legalName: "Pune Opticals Pvt Ltd",
      displayName: "Pune Opticals",
      nameNorm: "pune opticals pvt ltd",
      gstins: [
        {
          gstin: opts.customerGstin ?? "27AAACB0002B1Z6",
          stateCode: (opts.customerGstin ?? "27AAACB0002B1Z6").slice(0, 2),
          status: "active",
        },
      ],
      addresses: [
        {
          type: "shipping",
          stateName: opts.buyerState ?? "Maharashtra",
          isPrimary: true,
        },
      ],
      source: { module: "sales" },
    } as any);

    const legacyCustomer = await Customer.create({
      tenantId,
      header: { name: "Pune Opticals", displayName: "Pune Opticals" },
      gstin: opts.customerGstin ?? "27AAACB0002B1Z6",
      shipping_address: { state_name: opts.buyerState ?? "Maharashtra" },
      createdBy: USER_ID,
    } as any);

    await Party.updateOne({ _id: party._id }, { $set: { "legacyRefs.customerIds": [String(legacyCustomer._id)] } });
    await PartyRole.create({
      tenantId,
      partyId: party._id,
      role: "customer",
      status: "active",
      terms: {
        currency: "INR",
        ...(opts.creditLimitMinor !== undefined ? { creditLimitMinor: opts.creditLimitMinor } : {}),
      },
    });

    const wh = await Warehouse.create({
      tenantId,
      warehouseCode: "WH-BLR",
      name: "Bengaluru Main Warehouse",
      status: "active",
      createdBy: new mongoose.Types.ObjectId(USER_ID),
    } as any);

    const item = await ItemMaster.create({
      tenantId,
      code: opts.itemType === "service" ? "SRV-01" : "SB-10",
      name: opts.itemType === "service" ? "Consulting Retainer" : "SB-10 Sunglass Frame",
      nameNorm: opts.itemType === "service" ? "consulting retainer" : "sb-10 sunglass frame",
      kind: opts.itemType === "service" ? "service" : "stock",
      uom: { base: "PCS" },
      valuation: "moving_average",
      hsnSac: opts.itemType === "service" ? "998311" : "900410",
      gstRate: 18,
      standardCostMinor: Math.round((opts.unitCostMajor ?? 300) * 100),
      source: { module: "inventory" },
    } as any);

    if ((opts.stockQty ?? 0) > 0 && opts.itemType !== "service") {
      const { doc: receipt } = await createDocument({
        tenantId,
        docType: "inventory.transfer",
        actor: ACTOR,
        idempotencyKey: `seed-rcpt-${tenantId}`,
        data: {
          operation: "receipt",
          warehouseId: wh._id,
          scheduledAt: new Date("2026-10-01T10:00:00Z"),
          lines: [
            {
              itemId: item._id,
              qtyDemand: opts.stockQty,
              qtyDone: opts.stockQty,
              unitCostMinor: Math.round((opts.unitCostMajor ?? 300) * 100),
            },
          ],
        },
      });
      await transition({
        tenantId,
        docType: "inventory.transfer",
        docId: String(receipt._id),
        action: "validate",
        actor: ACTOR,
        idempotencyKey: `seed-rcpt-val-${tenantId}`,
      });
    }

    return { party, legacyCustomer, warehouse: wh, item };
  }

  it("GT-SAL-1: quote -> convert -> confirm (credit+ATP+reserve+delivery) -> validate COGS -> invoice delivered -> 40% margin -> credit hold on second order", async () => {
    const T = "t-sal-gt1";
    activeUser = { id: USER_ID, tenantId: T, role: "admin", name: "Admin" };
    const { party, warehouse, item } = await seedSalesTenant(T, {
      sellerState: "Karnataka",
      companyGstin: "29AAACA0001A1Z5",
      buyerState: "Maharashtra",
      customerGstin: "27AAACB0002B1Z6",
      creditLimitMinor: 10_000_000, // ₹1,00,000
      stockQty: 10,
      unitCostMajor: 300,
    });

    // 1. Create sales.quote -> accept -> convert to draft sales.order
    const { doc: quote } = await createDocument({
      tenantId: T,
      docType: "sales.quote",
      actor: ACTOR,
      idempotencyKey: "qt-gt1",
      data: {
        partyId: party._id,
        lineItems: [{ itemId: item._id, name: "SB-10", qty: 10, unitPrice: 500, taxRate: 18 }],
      },
    });
    expect(quote.totalAmount).toBe(5900);

    await transition({
      tenantId: T,
      docType: "sales.quote",
      docId: String(quote._id),
      action: "send",
      actor: ACTOR,
      idempotencyKey: "qt-gt1-send",
    });
    await transition({
      tenantId: T,
      docType: "sales.quote",
      docId: String(quote._id),
      action: "accept",
      actor: ACTOR,
      idempotencyKey: "qt-gt1-acc",
    });
    const converted = await transition({
      tenantId: T,
      docType: "sales.quote",
      docId: String(quote._id),
      action: "convert",
      actor: ACTOR,
      idempotencyKey: "qt-gt1-conv",
      payload: { placeOfSupply: "Maharashtra" },
    });
    expect(converted.doc.status).toBe("converted");
    const orderId = String(converted.doc.saleOrderId);

    // 2. Confirm order -> credit pass, 10 reserved, delivery created, sales.order.confirmed emitted
    const confirmed = await transition({
      tenantId: T,
      docType: "sales.order",
      docId: orderId,
      action: "confirm",
      actor: ACTOR,
      idempotencyKey: "so-gt1-conf",
      payload: { warehouseId: String(warehouse._id) },
    });
    expect(confirmed.doc.status).toBe("confirmed");
    expect(confirmed.doc.credit?.result).toBe("pass");
    expect(confirmed.doc.deliveryTransferIds).toHaveLength(1);

    const quantAfterConfirm = await StockQuant.findOne({ tenantId: T, itemId: item._id }).lean<any>();
    expect(quantAfterConfirm.reserved).toBe(10);
    expect(await StockReservation.countDocuments({ tenantId: T, itemId: item._id, state: "active" })).toBe(1);
    expect(await AiEvent.countDocuments({ tenantId: T, eventKey: "sales.order.confirmed" })).toBe(1);

    // Cannot invoice before delivery when invoicePolicy === "delivered"
    const invoiceRoute = await import("@/app/api/v2/sales/orders/[id]/invoice/route");
    const preDelInv = await invoiceRoute.POST(makeReq(`http://localhost/api/v2/sales/orders/${orderId}/invoice`, { method: "POST", body: {} }), {
      params: Promise.resolve({ id: orderId }),
    });
    expect(preDelInv.status).toBe(422);

    // 3. Validate auto-created delivery -> COGS ₹3,000 & qtyDelivered === 10
    const deliveryId = String(confirmed.doc.deliveryTransferIds[0]);
    const validatedDel = await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: deliveryId,
      action: "validate",
      actor: ACTOR,
      idempotencyKey: "so-gt1-del-val",
      payload: { doneAt: "2026-10-05T10:00:00Z" },
    });
    expect(validatedDel.doc.state).toBe("done");

    const orderAfterDelivery: any = await SaleOrder.findById(orderId).lean();
    expect(orderAfterDelivery.status).toBe("delivered");
    expect(orderAfterDelivery.orderLines[0].qtyDelivered).toBe(10);

    // 4. Issue invoice from delivered qty via HTTP route & generate IRN + E-Way Bill
    const invRes = await invoiceRoute.POST(
      makeReq(`http://localhost/api/v2/sales/orders/${orderId}/invoice`, {
        method: "POST",
        headers: { "idempotency-key": "inv-gt1-1" },
        body: { invoiceDate: "2026-10-06", requestIrn: true },
      }),
      { params: Promise.resolve({ id: orderId }) },
    );
    expect(invRes.status).toBe(201);
    const invBody = await invRes.json();
    expect(invBody.invoice.totalAmount).toBe(5900);
    expect(invBody.invoice.taxes.gstBreakup).toMatchObject([{ label: "IGST", amount: 900 }]);
    expect(invBody.invoice.lineItems[0].salesOrderLineId).toBe(String(orderAfterDelivery.orderLines[0]._id));
    expect(invBody.invoice.deliveryMoveIds.length).toBeGreaterThan(0);
    expect(invBody.einvoice?.irn?.irn).toBeTruthy();
    expect(invBody.einvoice).toMatchObject({ test: true, invoice: { eInvoice: false, einvoice: { status: "test" } } });

    const orderAfterInv: any = await SaleOrder.findById(orderId).lean();
    expect(orderAfterInv.status).toBe("invoiced");
    expect(orderAfterInv.orderLines[0].qtyInvoiced).toBe(10);

    // 5. GET /api/v2/sales/orders/[id]/margin -> Revenue 5,000, COGS 3,000, Margin 2,000 (40%)
    const marginRoute = await import("@/app/api/v2/sales/orders/[id]/margin/route");
    const marginRes = await marginRoute.GET(makeReq(`http://localhost/api/v2/sales/orders/${orderId}/margin`), {
      params: Promise.resolve({ id: orderId }),
    });
    expect(marginRes.status).toBe(200);
    const marginBody = await marginRes.json();
    expect(marginBody.revenueMinor).toBe(500_000);
    expect(marginBody.cogsMinor).toBe(300_000);
    expect(marginBody.marginMinor).toBe(200_000);
    expect(marginBody.marginPct).toBe(40);

    // 6. Second order taking customer over ₹1,00,000 limit -> on_hold, attention item, 0 reserved
    const { doc: bigOrder } = await createDocument({
      tenantId: T,
      docType: "sales.order",
      actor: ACTOR,
      idempotencyKey: "so-gt1-big",
      data: {
        partyId: party._id,
        lines: [{ itemId: item._id, name: "SB-10", qty: 200, unitPrice: 500, taxRate: 18 }],
      },
    });
    const holdRes = await transition({
      tenantId: T,
      docType: "sales.order",
      docId: String(bigOrder._id),
      action: "confirm",
      actor: ACTOR,
      idempotencyKey: "so-gt1-big-conf",
    });
    expect(holdRes.doc.status).toBe("on_hold");
    expect(holdRes.doc.credit?.result).toBe("hold");
    expect(holdRes.doc.deliveryTransferIds ?? []).toHaveLength(0);
    expect(
      await AiAttentionItem.countDocuments({
        tenantId: T,
        workflowId: "credit-controller",
        "subject.id": String(bigOrder._id),
        state: "open",
      }),
    ).toBe(1);
    expect(await StockReservation.countDocuments({ tenantId: T, state: "active" })).toBe(0);

    const invCheck = await checkLedgerInvariants(T);
    expect(invCheck.ok).toBe(true);
    const extCheck = await checkExtendedInvariants(T);
    expect(extCheck.inv8.ok).toBe(true);
  }, 120_000);

  it("GT-SAL-P01, GT-SAL-P02, Export LUT s.13, ATP shortage, and SAL-04 GSP IRN idempotency + 24h cancel window", async () => {
    const T = "t-sal-gtp";
    activeUser = { id: USER_ID, tenantId: T, role: "admin", name: "Admin" };
    // Seller & Buyer both Karnataka -> intra-state CGST + SGST
    const { party, item } = await seedSalesTenant(T, {
      sellerState: "Karnataka",
      companyGstin: "29AAACA0001A1Z5",
      buyerState: "Karnataka",
      customerGstin: "29AAACB0002B1Z2",
      stockQty: 2,
      unitCostMajor: 300,
    });

    // 1. ATP guard blocks ordering 5 units when only 2 are available
    const { doc: atpOrder } = await createDocument({
      tenantId: T,
      docType: "sales.order",
      actor: ACTOR,
      idempotencyKey: "so-atp",
      data: {
        partyId: party._id,
        lines: [{ itemId: item._id, name: "SB-10", qty: 5, unitPrice: 500, taxRate: 18 }],
      },
    });
    await expect(
      transition({
        tenantId: T,
        docType: "sales.order",
        docId: String(atpOrder._id),
        action: "confirm",
        actor: ACTOR,
        idempotencyKey: "so-atp-conf",
      }),
    ).rejects.toMatchObject({ code: "GUARD_FAILED", details: { code: "ATP_SHORTAGE" } });
    expect(await StockReservation.countDocuments({ tenantId: T })).toBe(0);

    // 2. Intra-state goods sale GT-SAL-P01: CGST 9% + SGST 9%
    const { doc: intraOrder } = await createDocument({
      tenantId: T,
      docType: "sales.order",
      actor: ACTOR,
      idempotencyKey: "so-intra",
      data: {
        partyId: party._id,
        lines: [{ itemId: item._id, name: "SB-10", qty: 2, unitPrice: 50000, taxRate: 18 }],
      },
    });
    const intraConf = await transition({
      tenantId: T,
      docType: "sales.order",
      docId: String(intraOrder._id),
      action: "confirm",
      actor: ACTOR,
      idempotencyKey: "so-intra-conf",
    });
    await transition({
      tenantId: T,
      docType: "inventory.transfer",
      docId: String(intraConf.doc.deliveryTransferIds[0]),
      action: "validate",
      actor: ACTOR,
      idempotencyKey: "so-intra-del",
      payload: { doneAt: "2026-10-08T10:00:00Z" },
    });
    const intraInv = await invoiceDeliveredSaleOrder({
      tenantId: T,
      orderId: String(intraOrder._id),
      actor: ACTOR,
      invoiceDate: "2026-10-08",
      dueDate: "2026-12-31",
    });
    expect(intraInv.invoice.taxes.gstBreakup).toMatchObject([
      { label: "CGST", amount: 9000 },
      { label: "SGST", amount: 9000 },
    ]);

    // COR-24: no GSP, no company GSTIN fallback, no made-up pincodes: refused, and the invoice stays as it was.
    await GspConfig.updateOne({ tenantId: T }, { $set: { enabled: false } });
    await expect(generateSalesEinvoice(T, String(intraInv.invoice._id))).rejects.toMatchObject({ code: "GSP_NOT_CONNECTED", status: 422 });
    await GspConfig.updateOne({ tenantId: T }, { $set: { enabled: true } });
    await expect(generateSalesEinvoice(T, String(intraInv.invoice._id), { generateEway: true })).rejects.toMatchObject({ code: "EWAY_DETAILS_MISSING" });
    expect((await SalesInvoice.findById(intraInv.invoice._id).lean<any>()).einvoice?.irn).toBeUndefined();

    // 3. SAL-04 GSP IRN + E-Way Bill idempotency + 24h cancellation window check
    const einvRoute = await import("@/app/api/v2/sales/einvoice/[invoiceId]/route");
    const invId = String(intraInv.invoice._id);
    const e1 = await (
      await einvRoute.POST(
        makeReq(`http://localhost/api/v2/sales/einvoice/${invId}`, {
          method: "POST",
          body: { generateEway: true, fromPincode: "560001", toPincode: "560002", distanceKm: 25 },
        }),
        { params: Promise.resolve({ invoiceId: invId }) },
      )
    ).json();
    const e2 = await (
      await einvRoute.POST(
        makeReq(`http://localhost/api/v2/sales/einvoice/${invId}`, { method: "POST", body: { generateEway: true, fromPincode: "560001", toPincode: "560002", distanceKm: 25 } }),
        { params: Promise.resolve({ invoiceId: invId }) },
      )
    ).json();
    expect(e1.replayed).toBe(false);
    expect(e2.replayed).toBe(true);
    expect(e2.irn.irn).toBe(e1.irn.irn);
    expect(e1.eway.ewbNo).toBeTruthy();

    // Past 24h fails
    await expect(
      cancelSalesEinvoice(T, invId, { now: new Date(Date.now() + 26 * 60 * 60 * 1000) }),
    ).rejects.toMatchObject({ code: "IRN_CANCEL_WINDOW_EXPIRED" });

    // Within 24h succeeds
    const cancelRes = await einvRoute.DELETE(
      makeReq(`http://localhost/api/v2/sales/einvoice/${invId}`, { method: "DELETE", body: { reasonCode: "1", remarks: "Test" } }),
      { params: Promise.resolve({ invoiceId: invId }) },
    );
    expect(cancelRes.status).toBe(200);
    const cancelBody = await cancelRes.json();
    expect(cancelBody.invoice.einvoice.status).toBe("cancelled");

    // 4. GT-SAL-P02 service order (invoicePolicy: "ordered") with 10% 194J TDS + Export expired LUT rejection
    const srvItem = await ItemMaster.create({
      tenantId: T,
      code: "SRV-99",
      name: "Advisory Service",
      nameNorm: "advisory service",
      kind: "service",
      uom: { base: "PCS" },
      hsnSac: "998311",
      gstRate: 18,
      source: { module: "sales" },
    } as any);
    const { doc: srvOrder } = await createDocument({
      tenantId: T,
      docType: "sales.order",
      actor: ACTOR,
      idempotencyKey: "so-srv",
      data: {
        partyId: party._id,
        invoicePolicy: "ordered",
        lines: [{ itemId: srvItem._id, name: "Advisory Service", qty: 1, unitPrice: 100000, taxRate: 18 }],
      },
    });
    await transition({
      tenantId: T,
      docType: "sales.order",
      docId: String(srvOrder._id),
      action: "confirm",
      actor: ACTOR,
      idempotencyKey: "so-srv-conf",
    });
    await expect(
      invoiceDeliveredSaleOrder({
        tenantId: T,
        orderId: String(srvOrder._id),
        actor: ACTOR,
        invoiceDate: "2026-10-10",
        exportUnderLut: true,
        lutNumber: "LUT-OLD",
        lutValidTo: "2026-03-31",
      }),
    ).rejects.toMatchObject({ code: "LUT_EXPIRED" });

    const srvInv = await invoiceDeliveredSaleOrder({
      tenantId: T,
      orderId: String(srvOrder._id),
      actor: ACTOR,
      invoiceDate: "2026-10-10",
      tdsSection: "194J",
      tdsRate: 10,
    });
    expect(srvInv.invoice.taxes.tds).toBe(10000);
    expect(srvInv.invoice.totalAmount).toBe(108000); // 1,18,000 - 10,000 TDS receivable
  }, 120_000);
});
