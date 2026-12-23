import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import Warehouse from "@/models/inventory/Warehouse";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { postEvent } from "@/lib/accounting/postEvent";
import { DOCUMENT_STATUS, QUOTE_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { GST_STATE_CODES, normalizeIndianState } from "@/lib/constants/indianStates";
import { enqueueBusinessEvent, toMinor } from "@/lib/events/outbox";
import { createDocument, transition } from "@/lib/kernel";
import { KernelError, type KernelActor, type TransitionContext } from "@/lib/kernel/types";
import { ensureDefaultLocations, getItemAtp } from "@/lib/inventory/locations";
import { releaseTransferReservations } from "@/lib/inventory/transferEngine";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import {
  cancelEwayBill,
  cancelIrn,
  generateEwayBill,
  generateIrn,
  GspNotConnectedError,
  type CancelEwayBillPayload,
  type CancelIrnPayload,
  type GenerateEwayBillPayload,
  type GenerateIrnPayload,
} from "@/lib/country-packs/gsp";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { generateInvoiceNumber } from "@/lib/sales/invoiceNumbering";
import { generateQuoteNumber } from "@/lib/sales/quoteNumbering";
import { generateSaleOrderNumber } from "@/lib/sales/saleOrderNumbering";

/**
 * SAL-01..04 (Cross-module 07 pp. 1-6; PRD §67.16.2):
 * Sales quote & order kernel guards (credit limit, overdue AR, ATP), auto-delivery reservation,
 * delivered-quantity invoicing via postEvent, Revenue-vs-COGS margin trace, and GSP IRN/EWB.
 */

const DEFAULT_MAX_AUTO_DISCOUNT_PCT = 15;
const IRN_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;

function indianStateCodeFromGstin(gstin?: string): string | undefined {
  if (!gstin) return undefined;
  const m = /^(\d{2})[A-Z]{5}\d{4}[A-Z]/i.exec(gstin.trim());
  return m ? GST_STATE_CODES[m[1]] : undefined;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export class SalesEngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 422,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SalesEngineError";
  }
}

export interface ResolvedSalesParty {
  partyId?: mongoose.Types.ObjectId;
  customerId?: mongoose.Types.ObjectId;
  partnerRefId: mongoose.Types.ObjectId;
  displayName: string;
  gstin?: string;
  stateName?: string;
  creditLimitMinor?: number;
  roleBlocked: boolean;
}

export async function resolveSalesParty(
  tenantId: string,
  rawId: unknown,
  opts: { session?: ClientSession | null; requireCustomerRole?: boolean } = {},
): Promise<ResolvedSalesParty> {
  if (!rawId || !mongoose.isValidObjectId(String(rawId))) {
    throw new KernelError("VALIDATION_ERROR", "A valid customer or party id is required.");
  }
  const oid = new mongoose.Types.ObjectId(String(rawId));
  const session = opts.session ?? null;

  let party: any = await Party.findOne({ _id: oid, tenantId }).session(session).lean();
  let customer: any = await Customer.findOne({ _id: oid, tenantId }).session(session).lean();

  if (!party && customer) {
    party = await Party.findOne({ tenantId, "legacyRefs.customerIds": String(customer._id), mergedInto: { $exists: false } })
      .session(session)
      .lean();
  }
  if (party && !customer && Array.isArray(party.legacyRefs?.customerIds) && party.legacyRefs.customerIds[0]) {
    const cid = String(party.legacyRefs.customerIds[0]);
    if (mongoose.isValidObjectId(cid)) {
      customer = await Customer.findOne({ _id: cid, tenantId }).session(session).lean();
    }
  }

  if (!party && !customer) {
    throw new KernelError("DOC_NOT_FOUND", `Sales customer/party "${String(rawId)}" was not found.`);
  }

  const partyId = party?._id ? new mongoose.Types.ObjectId(String(party._id)) : undefined;
  const customerId = customer?._id ? new mongoose.Types.ObjectId(String(customer._id)) : undefined;

  let customerRole: any = null;
  let anyRole: any[] = [];
  if (partyId) {
    anyRole = await PartyRole.find({ tenantId, partyId }).session(session).lean<any[]>();
    customerRole = anyRole.find((r) => r.role === "customer") ?? null;
  }

  const enforceRole = opts.requireCustomerRole ?? (await isKernelModuleEnabled(tenantId, "sales"));
  if (enforceRole && partyId && !customerRole && !customer) {
    throw new KernelError("VALIDATION_ERROR", "Selected party does not carry the customer role.", {
      code: "CUSTOMER_ROLE_REQUIRED",
      partyId: String(partyId),
    });
  }

  const activeGstin = Array.isArray(party?.gstins)
    ? party.gstins.find((g: any) => g.status === "active")?.gstin ?? party.gstins[0]?.gstin
    : undefined;
  const primaryAddr = Array.isArray(party?.addresses)
    ? party.addresses.find((a: any) => a.type === "shipping" && a.isPrimary) ??
      party.addresses.find((a: any) => a.isPrimary) ??
      party.addresses[0]
    : undefined;

  const creditLimitMinor =
    typeof customerRole?.terms?.creditLimitMinor === "number"
      ? customerRole.terms.creditLimitMinor
      : typeof (customer as any)?.creditLimit === "number"
        ? Math.round((customer as any).creditLimit * 100)
        : undefined;

  return {
    partyId,
    customerId,
    partnerRefId: customerId ?? partyId!,
    displayName: String(party?.displayName ?? party?.legalName ?? customer?.header?.displayName ?? customer?.header?.name ?? "Customer"),
    gstin: activeGstin || customer?.gstin,
    stateName: primaryAddr?.stateName || customer?.shipping_address?.state_name || customer?.address_tab?.state_name,
    creditLimitMinor,
    roleBlocked: customerRole?.status === "blocked",
  };
}

/**
 * Computes open AR + confirmed unbilled sales order exposure and checks customer credit limit & overdue AR.
 */
export async function checkCustomerCredit(
  tenantId: string,
  partyOrCustomerId: unknown,
  orderAmountMinor: number,
  session?: ClientSession | null,
  opts: { excludeOrderId?: unknown; asOf?: Date } = {},
): Promise<{
  pass: boolean;
  reason?: string;
  limitMinor?: number;
  openArMinor: number;
  overdueMinor: number;
  unbilledOrderMinor: number;
  exposureMinor: number;
}> {
  const party = await resolveSalesParty(tenantId, partyOrCustomerId, { session, requireCustomerRole: false });
  const now = opts.asOf ?? new Date();
  const idCandidates = [party.partyId, party.customerId, party.partnerRefId].filter(
    (v): v is mongoose.Types.ObjectId => Boolean(v),
  );

  if (party.roleBlocked) {
    return {
      pass: false,
      reason: `Customer "${party.displayName}" has credit status "blocked".`,
      limitMinor: party.creditLimitMinor,
      openArMinor: 0,
      overdueMinor: 0,
      unbilledOrderMinor: 0,
      exposureMinor: orderAmountMinor,
    };
  }

  const [salesInvoices, finInvoices, openOrders] = await Promise.all([
    SalesInvoice.find({
      tenantId,
      isCreditNote: { $ne: true },
      isHistoryOnly: { $ne: true },
      status: { $in: [SALES_INVOICE_STATUS.SAVED, SALES_INVOICE_STATUS.PARTIALLY_PAID, SALES_INVOICE_STATUS.OVERDUE] },
      $or: [{ partyId: { $in: idCandidates } }, { customerId: { $in: idCandidates } }],
    })
      .select("totalAmount payments dueDate markedFullyPaid")
      .session(session ?? null)
      .lean<any[]>(),
    Invoice.find({
      tenantId,
      moveType: "out_invoice",
      isHistoryOnly: { $ne: true },
      status: DOCUMENT_STATUS.POSTED,
      partnerId: { $in: idCandidates },
      amountResidual: { $gt: 0 },
    })
      .select("amountResidual dueDate")
      .session(session ?? null)
      .lean<any[]>(),
    SaleOrder.find({
      tenantId,
      status: { $in: ["confirmed", "partially_delivered", "delivered"] },
      ...(opts.excludeOrderId && mongoose.isValidObjectId(String(opts.excludeOrderId))
        ? { _id: { $ne: new mongoose.Types.ObjectId(String(opts.excludeOrderId)) } }
        : {}),
      $or: [{ partyId: { $in: idCandidates } }, { "header.partnerId": { $in: idCandidates } }],
    })
      .select("orderLines totals")
      .session(session ?? null)
      .lean<any[]>(),
  ]);

  let openArMinor = 0;
  let overdueMinor = 0;
  for (const inv of salesInvoices) {
    if (inv.markedFullyPaid) continue;
    const paidMinor = Array.isArray(inv.payments)
      ? inv.payments.reduce((s: number, p: any) => s + toMinor(Number(p.amount || 0)), 0)
      : 0;
    const residual = Math.max(0, toMinor(Number(inv.totalAmount || 0)) - paidMinor);
    if (residual <= 0) continue;
    openArMinor += residual;
    if (inv.dueDate && new Date(inv.dueDate).getTime() < now.getTime()) {
      overdueMinor += residual;
    }
  }
  for (const fi of finInvoices) {
    const residual = Math.max(0, toMinor(Number(fi.amountResidual || 0)));
    if (residual <= 0) continue;
    openArMinor += residual;
    if (fi.dueDate && new Date(fi.dueDate).getTime() < now.getTime()) {
      overdueMinor += residual;
    }
  }

  let unbilledOrderMinor = 0;
  for (const ord of openOrders) {
    const lines = Array.isArray(ord.orderLines) ? ord.orderLines : [];
    const totalOrderedQty = lines.reduce((s: number, l: any) => s + Math.max(0, Number(l.productQty || 0)), 0);
    if (totalOrderedQty <= 0) continue;
    const unbilledQty = lines.reduce(
      (s: number, l: any) => s + Math.max(0, Number(l.productQty || 0) - Number(l.qtyInvoiced || 0)),
      0,
    );
    if (unbilledQty <= 0) continue;
    const ordTotalMinor = toMinor(Number(ord.totals?.amountTotal || 0));
    unbilledOrderMinor += Math.round((ordTotalMinor * unbilledQty) / totalOrderedQty);
  }

  const exposureMinor = openArMinor + unbilledOrderMinor + Math.max(0, orderAmountMinor);

  if (overdueMinor > 0) {
    return {
      pass: false,
      reason: `Customer "${party.displayName}" has overdue AR of ₹${(overdueMinor / 100).toFixed(2)}.`,
      limitMinor: party.creditLimitMinor,
      openArMinor,
      overdueMinor,
      unbilledOrderMinor,
      exposureMinor,
    };
  }

  if (typeof party.creditLimitMinor === "number" && party.creditLimitMinor >= 0 && exposureMinor > party.creditLimitMinor) {
    return {
      pass: false,
      reason: `Projected exposure ₹${(exposureMinor / 100).toFixed(2)} exceeds credit limit ₹${(party.creditLimitMinor / 100).toFixed(2)}.`,
      limitMinor: party.creditLimitMinor,
      openArMinor,
      overdueMinor,
      unbilledOrderMinor,
      exposureMinor,
    };
  }

  return {
    pass: true,
    limitMinor: party.creditLimitMinor,
    openArMinor,
    overdueMinor,
    unbilledOrderMinor,
    exposureMinor,
  };
}

async function isStockableSalesItem(
  tenantId: string,
  itemId: unknown,
  session?: ClientSession | null,
): Promise<{ tracked: boolean; itemMasterId?: string; productId?: string; name?: string; uom?: string; stockableOnly: boolean }> {
  if (!itemId || !mongoose.isValidObjectId(String(itemId))) {
    return { tracked: false, stockableOnly: false };
  }
  const oid = new mongoose.Types.ObjectId(String(itemId));
  const [im, prod] = await Promise.all([
    ItemMaster.findOne({ _id: oid, tenantId }).select("_id name kind uom").session(session ?? null).lean<any>(),
    Product.findOne({ _id: oid, tenantId }).select("_id header tab_general_information").session(session ?? null).lean<any>(),
  ]);

  if (im) {
    const kind = String(im.kind ?? "stock");
    const isService = kind === "service";
    return {
      tracked: kind === "stock",
      itemMasterId: String(im._id),
      name: String(im.name ?? "Item"),
      uom: String(im.uom?.base ?? "PCS"),
      stockableOnly: !isService && kind === "stock",
    };
  }
  if (prod) {
    const pType = String(prod.tab_general_information?.type ?? "consu");
    const isService = pType === "service";
    return {
      tracked: !isService,
      productId: String(prod._id),
      name: String(prod.header?.name ?? "Item"),
      uom: "PCS",
      stockableOnly: pType === "product" || pType === "storable",
    };
  }
  return { tracked: false, stockableOnly: false };
}

export async function checkOrderAtp(
  tenantId: string,
  lines: Array<Record<string, any>>,
  asOfDate?: Date,
  session?: ClientSession | null,
): Promise<{ pass: boolean; shortages: Array<{ itemId: string; name: string; required: number; available: number }> }> {
  const shortages: Array<{ itemId: string; name: string; required: number; available: number }> = [];
  for (const line of lines) {
    const rawItemId = line.productId ?? line.itemId;
    const qty = Math.max(0, Number(line.productQty ?? line.qty ?? 0));
    if (!rawItemId || !(qty > 0)) continue;
    const meta = await isStockableSalesItem(tenantId, rawItemId, session);
    if (!meta.tracked) continue;
    const atp = await getItemAtp(tenantId, {
      itemId: String(rawItemId),
      warehouseId: line.warehouseId ? String(line.warehouseId) : undefined,
      asOfDate,
    });
    if (meta.stockableOnly && atp.available < qty) {
      shortages.push({
        itemId: String(rawItemId),
        name: String(line.name ?? meta.name ?? rawItemId),
        required: qty,
        available: atp.available,
      });
    }
  }
  return { pass: shortages.length === 0, shortages };
}

/**
 * Normalizes and validates a kernel `sales.quote` payload prior to creation.
 */
export async function beforeCreateSalesQuote(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
): Promise<Record<string, unknown>> {
  const resolvedParty = await resolveSalesParty(ctx.tenantId, input.partyId ?? input.customerId, {
    session: ctx.session,
  });

  const rawLines = Array.isArray(input.lineItems)
    ? (input.lineItems as Array<Record<string, unknown>>)
    : Array.isArray(input.lines)
      ? (input.lines as Array<Record<string, unknown>>)
      : [];
  if (rawLines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "Sales quote requires at least one line item.");
  }

  const normalizedInputs = rawLines.map((l) => {
    const rawItemId = l.itemId ?? l.productId;
    const qty = Math.max(0.0001, Number(l.qty ?? l.quantity ?? 1));
    const unitPrice = Math.max(0, Number(l.unitPrice ?? l.unit_price ?? 0));
    const discount = Math.max(0, Number(l.discount ?? l.discountPct ?? l.discount_percent ?? 0));
    const discountMode = (l.discountMode === "amount" ? "amount" : "percent") as "percent" | "amount";
    const taxRate = Math.max(0, Number(l.taxRate ?? l.gstRate ?? l.tax_percent ?? 0));
    return {
      ...(rawItemId && mongoose.isValidObjectId(String(rawItemId))
        ? { itemId: new mongoose.Types.ObjectId(String(rawItemId)) }
        : {}),
      name: String(l.name ?? l.item_name ?? l.description ?? "Item").trim(),
      description: l.description ? String(l.description) : undefined,
      qty,
      unit: l.unit ? String(l.unit) : l.uom ? String(l.uom) : "PCS",
      unitPrice,
      discount,
      discountMode,
      taxRate,
      hsn: l.hsn ? String(l.hsn) : undefined,
      gstTreatment: l.gstTreatment ? String(l.gstTreatment) : undefined,
      promisedDate: l.promisedDate ? new Date(String(l.promisedDate)) : undefined,
    };
  });

  const totals = computeInvoiceTotals({
    lineItems: normalizedInputs,
    itemLevelDiscountPercent: Number(input.itemLevelDiscountPercent ?? 0) || 0,
    extraDiscount: Number(input.extraDiscount ?? 0) || 0,
    extraDiscountMode: input.extraDiscountMode === "percent" ? "percent" : "amount",
  });

  const lineItems = totals.computedLines.map((c, idx) => ({
    ...normalizedInputs[idx],
    lineTotal: round2(c.lineTotal),
  }));

  const maxDiscountPct = Math.max(
    0,
    Number(input.itemLevelDiscountPercent ?? 0) || 0,
    ...normalizedInputs.map((l) => (l.discountMode === "percent" ? l.discount : l.unitPrice > 0 ? (l.discount / (l.unitPrice * l.qty)) * 100 : 0)),
  );

  let quoteNumber = input.quoteNumber ? String(input.quoteNumber).trim() : input.number ? String(input.number).trim() : "";
  if (!quoteNumber) {
    quoteNumber = (await generateQuoteNumber(ctx.tenantId)).number;
  }

  const approvalRequired = maxDiscountPct > DEFAULT_MAX_AUTO_DISCOUNT_PCT;
  if (approvalRequired && input.requireDiscountApproval === true && mongoose.models?.PlatformApprovalPolicy) {
    const policy = await PlatformApprovalPolicy.findOne({
      tenantId: ctx.tenantId,
      docType: "sales.discount.approve",
      active: true,
    })
      .session(ctx.session ?? null)
      .lean<any>();
    if (policy && ctx.actor.kind === "user" && mongoose.isValidObjectId(ctx.actor.id)) {
      const targetDocId = new mongoose.Types.ObjectId();
      const [reqDoc] = await PlatformApprovalRequest.create(
        [
          {
            tenantId: ctx.tenantId,
            policyKey: policy.key,
            policyId: policy._id,
            docType: "sales.quote",
            docId: String(targetDocId),
            requestedBy: ctx.actor.id,
            totalLevels: Array.isArray(policy.levels) ? Math.max(1, policy.levels.length) : 1,
            matchedLevels: Array.isArray(policy.levels) ? policy.levels : [],
            approverIds: [],
            quorum: policy.levels?.[0]?.quorum ?? 1,
            status: "pending",
            currentLevel: 0,
          },
        ],
        { session: ctx.session ?? undefined },
      );
      return {
        ...input,
        _id: targetDocId,
        quoteNumber,
        partyId: resolvedParty.partyId,
        customerId: resolvedParty.customerId ?? resolvedParty.partnerRefId,
        currency: input.currency ? String(input.currency) : "INR",
        version: typeof input.version === "number" ? input.version : 1,
        quoteDate: input.quoteDate ? new Date(String(input.quoteDate)) : new Date(),
        expiryDate: input.expiryDate ? new Date(String(input.expiryDate)) : input.validUntil ? new Date(String(input.validUntil)) : undefined,
        lineItems,
        taxableAmount: round2(totals.taxableAmount),
        totalDiscount: round2(totals.totalDiscount),
        totalAmount: round2(totals.totalAmount + (Number(input.adjustment) || 0)),
        approvals: { discount: reqDoc._id as mongoose.Types.ObjectId },
        createdBy:
          input.createdBy && mongoose.isValidObjectId(String(input.createdBy))
            ? new mongoose.Types.ObjectId(String(input.createdBy))
            : mongoose.isValidObjectId(ctx.actor.id)
              ? new mongoose.Types.ObjectId(ctx.actor.id)
              : new mongoose.Types.ObjectId(),
      };
    }
  }

  return {
    ...input,
    quoteNumber,
    partyId: resolvedParty.partyId,
    customerId: resolvedParty.customerId ?? resolvedParty.partnerRefId,
    currency: input.currency ? String(input.currency) : "INR",
    version: typeof input.version === "number" ? input.version : 1,
    quoteDate: input.quoteDate ? new Date(String(input.quoteDate)) : new Date(),
    expiryDate: input.expiryDate ? new Date(String(input.expiryDate)) : input.validUntil ? new Date(String(input.validUntil)) : undefined,
    lineItems,
    taxableAmount: round2(totals.taxableAmount),
    totalDiscount: round2(totals.totalDiscount),
    totalAmount: round2(totals.totalAmount + (Number(input.adjustment) || 0)),
    createdBy:
      input.createdBy && mongoose.isValidObjectId(String(input.createdBy))
        ? new mongoose.Types.ObjectId(String(input.createdBy))
        : mongoose.isValidObjectId(ctx.actor.id)
          ? new mongoose.Types.ObjectId(ctx.actor.id)
          : new mongoose.Types.ObjectId(),
  };
}

/**
 * Transitions a `sales.quote` to `"converted"` and creates a draft `sales.order` linked by `quoteId`.
 */
export async function convertSalesQuoteToOrder(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const { tenantId, doc, actor, session, payload } = ctx;
  if (doc.saleOrderId) {
    return { saleOrderId: doc.saleOrderId };
  }

  const orderLines = (Array.isArray(doc.lineItems) ? doc.lineItems : []).map((li: any) => {
    const qty = Math.max(0.0001, Number(li.qty ?? 1));
    const unitPrice = Math.max(0, Number(li.unitPrice ?? 0));
    const discount = Math.max(0, Number(li.discount ?? 0));
    const mode = li.discountMode === "amount" ? "amount" : "percent";
    const net = mode === "percent" ? qty * unitPrice * (1 - discount / 100) : Math.max(0, qty * unitPrice - discount);
    return {
      ...(li.itemId ? { productId: li.itemId } : {}),
      name: String(li.name ?? "Item"),
      productQty: qty,
      qtyDelivered: 0,
      qtyInvoiced: 0,
      priceUnit: unitPrice,
      discount,
      discountMode: mode,
      taxRate: Number(li.taxRate ?? 0),
      hsn: li.hsn,
      gstTreatment: li.gstTreatment,
      priceSubtotal: round2(net),
      taxIds: [],
    };
  });

  const { doc: orderDoc } = await createDocument({
    tenantId,
    docType: "sales.order",
    actor,
    idempotencyKey: `quote-convert:${String(doc._id)}`,
    session,
    data: {
      quoteId: doc._id,
      quoteNumber: doc.quoteNumber,
      partyId: doc.partyId,
      invoicePolicy: payload?.invoicePolicy === "ordered" ? "ordered" : "delivered",
      placeOfSupply: payload?.placeOfSupply,
      header: {
        partnerId: doc.customerId ?? doc.partyId,
        dateOrder: new Date(),
        validityDate: doc.expiryDate,
        pricelistId: doc.priceListId,
      },
      orderLines,
    },
  });

  return {
    saleOrderId: orderDoc._id,
    status: "converted",
  };
}

/**
 * Normalizes and computes exact server-side totals for a `sales.order` document.
 */
export async function beforeCreateSaleOrder(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
): Promise<Record<string, unknown>> {
  const headerIn = ((input.header as Record<string, unknown>) ?? {}) as Record<string, unknown>;
  const resolvedParty = await resolveSalesParty(
    ctx.tenantId,
    input.partyId ?? headerIn.partnerId ?? input.partnerId,
    { session: ctx.session },
  );

  const rawLines = Array.isArray(input.orderLines)
    ? (input.orderLines as Array<Record<string, unknown>>)
    : Array.isArray(input.lines)
      ? (input.lines as Array<Record<string, unknown>>)
      : [];
  if (rawLines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "Sales order requires at least one order line.");
  }

  let amountUntaxed = 0;
  let amountTax = 0;
  const orderLines = rawLines.map((l) => {
    const rawItemId = l.productId ?? l.itemId;
    const productQty = Math.max(0.0001, Number(l.productQty ?? l.qty ?? 1));
    const priceUnit = Math.max(0, Number(l.priceUnit ?? l.unitPrice ?? 0));
    const discount = Math.max(0, Number(l.discount ?? l.discountPct ?? 0));
    const discountMode = (l.discountMode === "amount" ? "amount" : "percent") as "percent" | "amount";
    const taxRate = Math.max(0, Number(l.taxRate ?? l.gstRate ?? 0));
    const gross = productQty * priceUnit;
    const discAmt = discountMode === "percent" ? (gross * discount) / 100 : Math.min(gross, discount);
    const subtotal = round2(Math.max(0, gross - discAmt));
    const lineTax = round2((subtotal * taxRate) / 100);
    amountUntaxed = round2(amountUntaxed + subtotal);
    amountTax = round2(amountTax + lineTax);
    return {
      ...(rawItemId && mongoose.isValidObjectId(String(rawItemId))
        ? { productId: new mongoose.Types.ObjectId(String(rawItemId)) }
        : {}),
      name: String(l.name ?? l.description ?? "Item").trim(),
      productQty,
      qtyDelivered: 0,
      qtyInvoiced: 0,
      priceUnit,
      discount,
      discountMode,
      taxRate,
      hsn: l.hsn ? String(l.hsn) : undefined,
      gstTreatment: l.gstTreatment ? String(l.gstTreatment) : undefined,
      taxIds: Array.isArray(l.taxIds) ? l.taxIds : [],
      ...(l.warehouseId && mongoose.isValidObjectId(String(l.warehouseId))
        ? { warehouseId: new mongoose.Types.ObjectId(String(l.warehouseId)) }
        : {}),
      ...(l.projectId && mongoose.isValidObjectId(String(l.projectId))
        ? { projectId: new mongoose.Types.ObjectId(String(l.projectId)) }
        : {}),
      ...(l.dims && typeof l.dims === "object" ? { dims: l.dims } : {}),
      priceSubtotal: subtotal,
    };
  });

  let orderName = headerIn.name ? String(headerIn.name).trim() : input.number ? String(input.number).trim() : "";
  if (!orderName) {
    orderName = (await generateSaleOrderNumber(ctx.tenantId)).number;
  }

  return {
    ...input,
    partyId: resolvedParty.partyId,
    placeOfSupply: input.placeOfSupply ? String(input.placeOfSupply) : resolvedParty.stateName,
    invoicePolicy: input.invoicePolicy === "ordered" ? "ordered" : "delivered",
    header: {
      ...headerIn,
      name: orderName,
      partnerId: resolvedParty.partnerRefId,
      dateOrder: headerIn.dateOrder ? new Date(String(headerIn.dateOrder)) : new Date(),
    },
    orderLines,
    totals: {
      amountUntaxed,
      amountTax,
      amountTotal: round2(amountUntaxed + amountTax + (Number(input.adjustment) || 0)),
    },
  };
}

/**
 * SAL-01 & SAL-02: Confirms a `sales.order`.
 * - Runs customer credit check (limit + overdue AR). On fail without override: moves to `on_hold`,
 *   raises a `credit-controller` attention item, and reserves zero stock (`GT-SAL-1` step 5).
 * - On pass: runs ATP guard on stockable items, creates an outbound `InventoryTransfer` delivery,
 *   reserves stock inside the transaction, and emits `sales.order.confirmed`.
 */
export async function confirmSalesOrderEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const { tenantId, doc, actor, payload, session } = ctx;
  const now = new Date();
  const orderAmountMinor = toMinor(Number(doc.totals?.amountTotal ?? 0));
  const partnerRef = doc.partyId ?? doc.header?.partnerId;
  const overrideCredit = payload?.overrideCredit === true;
  if (
    overrideCredit &&
    actor.kind !== "system" &&
    !["admin", "master-admin", "finance", "credit_controller"].includes(actor.role ?? "")
  ) {
    throw new KernelError(
      "FORBIDDEN",
      `Role "${actor.role ?? "none"}" is not permitted to override a customer credit hold.`,
    );
  }

  const creditRes = await checkCustomerCredit(tenantId, partnerRef, orderAmountMinor, session, {
    excludeOrderId: doc._id,
    asOf: now,
  });

  if (!creditRes.pass && !overrideCredit) {
    const titleText = `Credit hold on order ${String(doc.header?.name ?? doc._id)}`;
    await AiAttentionItem.create(
      [
        {
          tenantId,
          workflowId: "credit-controller",
          kind: "exception",
          module: "sales",
          severity: "warn",
          priority: "high",
          what: titleText,
          why: creditRes.reason ?? "Customer credit check failed.",
          proposedAction: "Request advance payment or admin credit override release",
          amountMinor: orderAmountMinor,
          impactAmount: Math.round(orderAmountMinor / 100),
          dedupeKey: `credit-hold:${String(doc._id)}`,
          state: "open",
          status: "open",
          subject: {
            type: "sales.order",
            id: String(doc._id),
            label: String(doc.header?.name ?? doc._id),
          },
          evidence: [
            {
              kind: "sales.order",
              ref: String(doc._id),
              label: creditRes.overdueMinor > 0 ? "Overdue AR detected" : "Credit limit exceeded",
            },
          ],
        },
      ],
      { session: session ?? undefined },
    );

    return {
      __toState: "on_hold",
      salesOrderStatus: "on_hold",
      credit: {
        checkedAt: now,
        result: "hold",
        reason: creditRes.reason,
        limitMinor: creditRes.limitMinor,
        openArMinor: creditRes.openArMinor,
        overdueMinor: creditRes.overdueMinor,
        exposureMinor: creditRes.exposureMinor,
      },
    };
  }

  const lines = Array.isArray(doc.orderLines) ? doc.orderLines : [];
  if (payload?.skipAtp !== true) {
    const atp = await checkOrderAtp(tenantId, lines, doc.header?.dateOrder, session);
    if (!atp.pass) {
      throw new KernelError(
        "GUARD_FAILED",
        `Insufficient ATP stock for ${atp.shortages.map((s) => `${s.name} (need ${s.required}, available ${s.available})`).join("; ")}.`,
        { code: "ATP_SHORTAGE", shortages: atp.shortages },
      );
    }
  }

  const stockLines: Array<Record<string, unknown>> = [];
  for (const l of lines) {
    const qty = Math.max(0, Number(l.productQty ?? 0));
    if (!(qty > 0) || !l.productId) continue;
    const itemMeta = await isStockableSalesItem(tenantId, l.productId, session);
    if (!itemMeta.tracked) continue;
    stockLines.push({
      itemId: l.productId,
      itemName: l.name ?? itemMeta.name,
      uom: itemMeta.uom ?? "PCS",
      qtyDemand: qty,
      qtyDone: qty,
      sourceLineId: l._id,
      ...(l.dims ? { dims: l.dims } : {}),
    });
  }

  const deliveryIds = Array.isArray(doc.deliveryTransferIds) ? [...doc.deliveryTransferIds] : [];
  if (stockLines.length > 0 && payload?.createDelivery !== false) {
    let warehouseId = payload?.warehouseId
      ? String(payload.warehouseId)
      : lines.find((l: any) => l.warehouseId)?.warehouseId
        ? String(lines.find((l: any) => l.warehouseId).warehouseId)
        : undefined;
    if (!warehouseId) {
      const existingWh = await Warehouse.findOne({ tenantId, status: { $ne: "inactive" } })
        .select("_id")
        .session(session ?? null)
        .lean<any>();
      if (existingWh) warehouseId = String(existingWh._id);
    }
    if (warehouseId) {
      const { doc: transferDoc } = await createDocument({
        tenantId,
        docType: "inventory.transfer",
        actor,
        idempotencyKey: `so-del-create:${String(doc._id)}:${deliveryIds.length + 1}`,
        session,
        data: {
          operation: "delivery",
          partyId: partnerRef,
          warehouseId,
          scheduledAt: now,
          source: {
            type: "sales.order",
            id: doc._id,
            number: doc.header?.name,
          },
          lines: stockLines,
        },
      });
      if (payload?.reserveStock !== false) {
        await transition({
          tenantId,
          docType: "inventory.transfer",
          docId: String(transferDoc._id),
          action: "reserve",
          actor,
          idempotencyKey: `so-del-reserve:${String(transferDoc._id)}`,
          session,
        });
      }
      deliveryIds.push(transferDoc._id);
    }
  }

  await enqueueBusinessEvent({
    tenantId,
    eventKey: "sales.order.confirmed",
    idempotencyKey: `sales.order.confirmed:${String(doc._id)}`,
    payload: {
      version: 1,
      documentId: String(doc._id),
      documentNumber: doc.header?.name ? String(doc.header.name) : undefined,
      status: "confirmed",
      previousStatus: String(ctx.previousState ?? "draft"),
      amountMinor: orderAmountMinor,
      occurredAt: now.toISOString(),
    },
    session,
  });

  await AiAttentionItem.updateMany(
    { tenantId, workflowId: "credit-controller", "subject.type": "sales.order", "subject.id": String(doc._id), state: "open" },
    { $set: { state: "done", status: "resolved", resolvedAt: now } },
    { session: session ?? undefined },
  );

  return {
    __toState: "confirmed",
    salesOrderStatus: "confirmed",
    ...(deliveryIds.length > 0 ? { deliveryTransferIds: deliveryIds } : {}),
    credit: {
      checkedAt: now,
      result: "pass",
      limitMinor: creditRes.limitMinor,
      openArMinor: creditRes.openArMinor,
      overdueMinor: creditRes.overdueMinor,
      exposureMinor: creditRes.exposureMinor,
      ...(overrideCredit
        ? {
            overrideBy: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
            overrideAt: now,
          }
        : {}),
    },
  };
}

export async function holdSalesOrderEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const now = new Date();
  return {
    salesOrderStatus: "on_hold",
    credit: {
      ...(ctx.doc.credit ?? {}),
      checkedAt: now,
      result: "hold",
      reason: ctx.reason ?? ctx.doc.credit?.reason ?? "Placed on credit hold",
    },
  };
}

export async function releaseSalesOrderEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const next = await confirmSalesOrderEffects({
    ...ctx,
    payload: { ...(ctx.payload ?? {}), overrideCredit: true },
  });
  return {
    ...next,
    __toState: "confirmed",
  };
}

export async function cancelSalesOrderEffects(ctx: TransitionContext): Promise<Record<string, unknown>> {
  const { tenantId, doc, actor, session } = ctx;
  const openDeliveries = await InventoryTransfer.find({
    tenantId,
    "source.type": "sales.order",
    "source.id": doc._id,
    state: { $in: ["draft", "ready", "qc"] },
  })
    .session(session ?? null)
    .lean<any[]>();

  for (const xfr of openDeliveries) {
    if (xfr.state === "ready" || xfr.state === "qc") {
      await releaseTransferReservations({
        ...ctx,
        docType: "inventory.transfer",
        doc: xfr,
      });
    }
    await InventoryTransfer.updateOne(
      { _id: xfr._id, tenantId, state: xfr.state },
      { $set: { state: "cancelled" } },
      { session: session ?? undefined },
    );
  }
  await AiAttentionItem.updateMany(
    { tenantId, "subject.type": "sales.order", "subject.id": String(doc._id), state: "open" },
    { $set: { state: "done", status: "dismissed", resolvedAt: new Date() } },
    { session: session ?? undefined },
  );
  return { salesOrderStatus: "void" };
}

/**
 * SAL-02: Called inside `transferEngine.validateTransferEffects` when a delivery or sales return
 * against `source: { type: "sales.order", id }` validates. Updates running `qtyDelivered` and order state.
 */
export async function recordSalesDeliveryOnOrder(
  tenantId: string,
  transfer: { _id: unknown; operation: string; source?: { type?: string; id?: unknown }; doneAt?: Date },
  validatedLines: Array<Record<string, any>>,
  session: ClientSession | null,
): Promise<void> {
  if (transfer.source?.type !== "sales.order" || !transfer.source?.id) return;
  if (transfer.operation !== "delivery" && transfer.operation !== "return_in") return;

  const orderId = String(transfer.source.id);
  if (!mongoose.isValidObjectId(orderId)) return;

  const order = await SaleOrder.findOne({ _id: orderId, tenantId }).session(session ?? null);
  if (!order) return;

  const sign = transfer.operation === "delivery" ? 1 : -1;
  const orderLines = order.orderLines as any[];
  const deliveredDeltas: Array<{ lineId: string; prevDelivered: number; newDelivered: number }> = [];

  for (const vLine of validatedLines) {
    const qty = Math.max(0, Number(vLine.qtyDone || vLine.qtyDemand || 0));
    if (!(qty > 0)) continue;
    const match =
      (vLine.sourceLineId && orderLines.find((ol) => String(ol._id) === String(vLine.sourceLineId))) ||
      orderLines.find((ol) => ol.productId && String(ol.productId) === String(vLine.itemId));
    if (match) {
      const prevDelivered = Math.max(0, Number(match.qtyDelivered ?? 0));
      const newDelivered = Math.max(0, prevDelivered + sign * qty);
      match.qtyDelivered = newDelivered;
      if (transfer.operation === "delivery" && newDelivered > prevDelivered) {
        deliveredDeltas.push({ lineId: String(match._id), prevDelivered, newDelivered });
      }
    }
  }

  const totalDelivered = orderLines.reduce((s, l) => s + Math.max(0, Number(l.qtyDelivered ?? 0)), 0);
  const allDelivered =
    orderLines.length > 0 && orderLines.every((l) => Math.max(0, Number(l.qtyDelivered ?? 0)) >= Number(l.productQty ?? 0));

  if (allDelivered) {
    order.shipmentStatus = "shipped" as any;
    if (!["invoiced", "closed", "cancelled"].includes(String(order.status))) {
      order.status = "delivered" as any;
    }
  } else if (totalDelivered > 0) {
    order.shipmentStatus = "partially_shipped" as any;
    if (!["invoiced", "closed", "cancelled"].includes(String(order.status))) {
      order.status = "partially_delivered" as any;
    }
  }

  const transferOid = new mongoose.Types.ObjectId(String(transfer._id));
  order.deliveryTransferIds = Array.from(
    new Set([...(order.deliveryTransferIds ?? []).map(String), String(transferOid)]),
  ).map((id) => new mongoose.Types.ObjectId(id));

  await order.save({ session: session ?? undefined });

  // PRD §67.16.2 S-03: release pre-delivery billed revenue from contract liability (customer_advance) on delivery.
  if (deliveredDeltas.length > 0) {
    const deferredAcc = await getRoleAccount(tenantId, "customer_advance", { session: session ?? undefined }).catch(() => null);
    if (deferredAcc) {
      const invoices = await SalesInvoice.find({
        tenantId,
        salesOrderId: order._id,
        status: { $ne: SALES_INVOICE_STATUS.CANCELLED },
      })
        .sort({ invoiceDate: 1, _id: 1 })
        .session(session ?? null)
        .lean<any[]>();
      const sysActor: KernelActor = { kind: "system", id: "system", name: "Delivery Revenue Release", role: "sales" };
      for (const delta of deliveredDeltas) {
        let offset = 0;
        for (const inv of invoices) {
          for (const il of inv.lineItems ?? []) {
            if (String(il.salesOrderLineId ?? "") !== delta.lineId) continue;
            const lineQty = Math.max(0, Number(il.qty ?? 0));
            if (!(lineQty > 0)) continue;
            const lineStart = offset;
            const lineEnd = offset + lineQty;
            offset = lineEnd;
            if (String(il.accountId ?? "") !== String(deferredAcc._id)) continue;
            const lineTaxableMinor = Math.round(Number(il.taxableValue ?? 0) * 100);
            if (!(lineTaxableMinor > 0)) continue;
            const prevCov = Math.min(lineQty, Math.max(0, delta.prevDelivered - lineStart));
            const newCov = Math.min(lineQty, Math.max(0, delta.newDelivered - lineStart));
            if (newCov <= prevCov) continue;
            const releaseMinor =
              Math.round((lineTaxableMinor * newCov) / lineQty) -
              Math.round((lineTaxableMinor * prevCov) / lineQty);
            if (!(releaseMinor > 0)) continue;
            const postRes = await postEvent(
              { tenantId, actor: sysActor, session },
              {
                type: "sales.revenue.recognised",
                docId: `${String(inv._id)}:${String(transfer._id)}:${delta.lineId}`,
                docNumber: inv.number,
                occurredAt: transfer.doneAt ?? new Date(),
                module: "sales",
                eventId: `del-revrec:${String(inv._id)}:${String(transfer._id)}:${delta.lineId}`,
                payload: {
                  version: 1,
                  docNumber: inv.number,
                  partnerId: String(inv.partyId ?? inv.customerId),
                  amount: releaseMinor / 100,
                  periodLabel: `DEL-${String(transfer._id).slice(-6)}`,
                  scheduleId: String(order._id),
                },
              },
            );
            if (postRes.ok === false) {
              throw new KernelError("GUARD_FAILED", `Deferred revenue release failed: ${postRes.detail}`, {
                code: postRes.code,
              });
            }
          }
        }
      }
    }
  }
}

/**
 * SAL-03 & PRD S-01..S-03: Creates and issues a `SalesInvoice` from delivered quantities
 * (or ordered quantities when `invoicePolicy === "ordered"`), links `salesOrderLineId` and
 * `deliveryMoveIds`, enforces state/GSTIN/LUT rules, and posts through `postEvent`.
 */
export async function invoiceDeliveredSaleOrder(input: {
  tenantId: string;
  orderId: string;
  actor: KernelActor;
  invoiceDate?: Date | string;
  dueDate?: Date | string;
  exportUnderLut?: boolean;
  lutNumber?: string;
  lutValidTo?: Date | string;
  tdsSection?: string;
  tdsRate?: number;
  deferRevenue?: boolean;
  requestIrn?: boolean;
  lineQuantities?: Record<string, number>;
  idempotencyKey?: string;
}): Promise<{ invoice: any; order: any; journalEntryId: mongoose.Types.ObjectId; einvoice?: any }> {
  const { tenantId, orderId, actor } = input;
  if (!mongoose.isValidObjectId(orderId)) {
    throw new SalesEngineError("VALIDATION_ERROR", "Invalid sales order id.", 400);
  }

  const invoiceDate = input.invoiceDate ? new Date(input.invoiceDate) : new Date();
  const dueDate = input.dueDate ? new Date(input.dueDate) : new Date(invoiceDate.getTime() + 30 * 24 * 60 * 60 * 1000);
  const idempKey = input.idempotencyKey ?? `sales-order-invoice:${orderId}:${Date.now()}`;

  const result = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    if (input.idempotencyKey) {
      const existingByIdemp = await SalesInvoice.findOne({ tenantId, reference: idempKey }).session(session);
      if (existingByIdemp) {
        const ord = await SaleOrder.findOne({ _id: orderId, tenantId }).session(session);
        return {
          invoice: existingByIdemp,
          order: ord,
          journalEntryId: existingByIdemp.journalEntryIds?.[0],
        };
      }
    }

    const order = await SaleOrder.findOne({ _id: orderId, tenantId }).session(session);
    if (!order) {
      throw new SalesEngineError("NOT_FOUND", `Sales order "${orderId}" not found.`, 404);
    }
    if (order.status === "on_hold" || order.status === "cancelled") {
      throw new SalesEngineError("ORDER_NOT_BILLABLE", `Cannot invoice order in "${order.status}" state.`, 409);
    }

    const party = await resolveSalesParty(tenantId, order.partyId ?? order.header?.partnerId, {
      session,
      requireCustomerRole: false,
    });
    const org = await Organization.findOne({ subdomain: tenantId }).session(session).lean<any>();
    const sellerState = org?.settings?.state;
    const companyGstin = org?.settings?.gstin || org?.settings?.taxId;
    const placeOfSupply = order.placeOfSupply || party.stateName;
    const customerGstin = party.gstin;
    const exportUnderLut = Boolean(input.exportUnderLut);

    if (exportUnderLut) {
      if (!input.lutNumber?.trim()) {
        throw new SalesEngineError("LUT_NUMBER_REQUIRED", "Export under LUT requires a valid LUT number.", 422);
      }
      if (!input.lutValidTo) {
        throw new SalesEngineError("LUT_VALIDITY_REQUIRED", "Export under LUT requires a LUT validity date.", 422);
      }
      const validTo = new Date(input.lutValidTo);
      if (Number.isNaN(validTo.getTime()) || validTo.getTime() < invoiceDate.getTime()) {
        throw new SalesEngineError("LUT_EXPIRED", "Export LUT has expired as of the invoice date.", 422);
      }
      if (indianStateCodeFromGstin(customerGstin) && !/sez|outside|export/i.test(String(placeOfSupply || ""))) {
        throw new SalesEngineError(
          "LUT_DOMESTIC_NOT_ALLOWED",
          "Zero-rated export under LUT cannot be applied to a domestic GSTIN customer.",
          422,
        );
      }
    }

    const policy = order.invoicePolicy === "ordered" ? "ordered" : "delivered";
    const orderLines = order.orderLines as any[];

    const transfers = await InventoryTransfer.find({
      tenantId,
      "source.type": "sales.order",
      "source.id": order._id,
      state: "done",
    })
      .select("_id")
      .session(session)
      .lean<any[]>();
    const transferIds = Array.from(
      new Set([...(order.deliveryTransferIds ?? []).map(String), ...transfers.map((t) => String(t._id))]),
    ).map((id) => new mongoose.Types.ObjectId(id));

    const deliveryMoves =
      transferIds.length > 0
        ? await StockLedgerMove.find({ tenantId, transferId: { $in: transferIds } })
            .select("_id itemId transferId")
            .session(session)
            .lean<any[]>()
        : [];

    const invoiceLinesInput: Array<any> = [];
    const billableMeta: Array<{
      orderLine: any;
      qtyToInvoice: number;
      deliveryMoveIds: mongoose.Types.ObjectId[];
      itemMeta: Awaited<ReturnType<typeof isStockableSalesItem>>;
    }> = [];

    for (const ol of orderLines) {
      const orderedQty = Math.max(0, Number(ol.productQty ?? 0));
      const deliveredQty = Math.max(0, Number(ol.qtyDelivered ?? 0));
      const invoicedQty = Math.max(0, Number(ol.qtyInvoiced ?? 0));
      const maxBillable = policy === "ordered" ? Math.max(0, orderedQty - invoicedQty) : Math.max(0, deliveredQty - invoicedQty);
      const overrideQty = input.lineQuantities?.[String(ol._id)];
      const qtyToInvoice = typeof overrideQty === "number" ? Math.min(maxBillable, Math.max(0, overrideQty)) : maxBillable;
      if (!(qtyToInvoice > 0)) continue;

      const lineMoves = ol.productId
        ? deliveryMoves.filter((m) => String(m.itemId) === String(ol.productId)).map((m) => m._id as mongoose.Types.ObjectId)
        : [];
      const itemMeta = await isStockableSalesItem(tenantId, ol.productId, session);

      billableMeta.push({ orderLine: ol, qtyToInvoice, deliveryMoveIds: lineMoves, itemMeta });
      invoiceLinesInput.push({
        itemId: ol.productId ? String(ol.productId) : undefined,
        name: ol.name,
        qty: qtyToInvoice,
        unit: itemMeta.uom ?? "PCS",
        unitPrice: Number(ol.priceUnit ?? 0),
        discount: Number(ol.discount ?? 0),
        discountMode: ol.discountMode === "amount" ? "amount" : "percent",
        taxRate: exportUnderLut ? 0 : Number(ol.taxRate ?? 0),
        hsn: ol.hsn,
        gstTreatment: exportUnderLut ? "zero_rated_lut" : ol.gstTreatment,
      });
    }

    if (billableMeta.length === 0) {
      throw new SalesEngineError(
        "NOTHING_TO_INVOICE",
        policy === "delivered"
          ? "No delivered quantity remaining to invoice."
          : "No ordered quantity remaining to invoice.",
        422,
      );
    }

    const sellerGstinState = indianStateCodeFromGstin(companyGstin);
    const buyerGstinState = indianStateCodeFromGstin(customerGstin);
    const effectiveSellerState = sellerState || sellerGstinState || "";
    const effectiveBuyerPos = placeOfSupply || buyerGstinState || effectiveSellerState;

    const totals = computeInvoiceTotals({
      lineItems: invoiceLinesInput,
      sellerState: effectiveSellerState,
      placeOfSupply: effectiveBuyerPos,
      tdsRate: Number(input.tdsRate ?? 0) || 0,
    });

    const isInter =
      sellerGstinState && buyerGstinState
        ? sellerGstinState !== buyerGstinState
        : normalizeIndianState(effectiveSellerState) !== normalizeIndianState(effectiveBuyerPos);

    const taxTotal = round2(totals.totalTax);
    const igst = exportUnderLut ? 0 : isInter ? taxTotal : 0;
    const cgst = exportUnderLut ? 0 : isInter ? 0 : round2(taxTotal / 2);
    const sgst = exportUnderLut ? 0 : isInter ? 0 : round2(taxTotal - cgst);

    const revenueAcc = await getRoleAccount(tenantId, "default_revenue", { session: session ?? undefined });
    const deferredAcc = await getRoleAccount(tenantId, "customer_advance", { session: session ?? undefined }).catch(() => null);

    // PRD §67.16.2 S-03: pre-delivery billing of stockable goods goes to contract liability (customer_advance), not revenue.
    const invoiceLinesDoc = totals.computedLines.map((c, idx) => {
      const m = billableMeta[idx];
      const undeliveredStock =
        m.itemMeta.tracked && Number(m.orderLine.qtyDelivered ?? 0) < Number(m.orderLine.qtyInvoiced ?? 0) + m.qtyToInvoice;
      const useDeferred = Boolean(input.deferRevenue) || undeliveredStock;
      const targetAcc = useDeferred && deferredAcc ? deferredAcc : revenueAcc;
      return {
        ...invoiceLinesInput[idx],
        salesOrderLineId: m.orderLine._id,
        deliveryMoveIds: m.deliveryMoveIds,
        accountId: targetAcc._id,
        gross: round2(c.gross),
        lineDiscountAmount: round2(c.lineDiscountAmount),
        taxableValue: round2(c.taxableValue),
        taxAmount: round2(c.taxAmount),
        lineTotal: round2(c.lineTotal),
      };
    });

    const invNumber = (await generateInvoiceNumber(tenantId)).number;
    const allDeliveryMoveIds = Array.from(
      new Set(billableMeta.flatMap((m) => m.deliveryMoveIds.map(String))),
    ).map((id) => new mongoose.Types.ObjectId(id));

    const gstBreakup = exportUnderLut
      ? []
      : isInter
        ? igst > 0
          ? [{ label: "IGST", amount: igst }]
          : []
        : [
            ...(cgst > 0 ? [{ label: "CGST", amount: cgst }] : []),
            ...(sgst > 0 ? [{ label: "SGST", amount: sgst }] : []),
          ];

    const invoiceDoc = (
      await SalesInvoice.create(
        [
          {
            tenantId,
            number: invNumber,
            type: exportUnderLut ? "Export LUT" : "Regular",
            customerId: party.customerId ?? party.partnerRefId,
            partyId: party.partyId,
            salesOrderId: order._id,
            deliveryTransferIds: transferIds,
            deliveryMoveIds: allDeliveryMoveIds,
            invoiceDate,
            dueDate,
            reference: input.idempotencyKey ? idempKey : order.header?.name,
            placeOfSupply: effectiveBuyerPos || undefined,
            companyGstin,
            customerGstin,
            exportUnderLut,
            lutNumber: input.lutNumber,
            lutValidTo: input.lutValidTo ? new Date(input.lutValidTo) : undefined,
            lineItems: invoiceLinesDoc,
            taxableAmount: round2(totals.taxableAmount),
            totalDiscount: round2(totals.totalDiscount),
            totalAmount: round2(totals.taxableAmount + igst + cgst + sgst - totals.tdsAmount),
            taxes: {
              tds: totals.tdsAmount,
              tcs: 0,
              gstBreakup,
            },
            status: SALES_INVOICE_STATUS.SAVED,
            createdBy: mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : undefined,
          },
        ],
        { session },
      )
    )[0];

    const postTaxes = exportUnderLut
      ? []
      : isInter
        ? igst > 0
          ? [{ kind: "IGST", amount: igst, base: round2(totals.taxableAmount) }]
          : []
        : [
            ...(cgst > 0 ? [{ kind: "CGST", amount: cgst, base: round2(totals.taxableAmount) }] : []),
            ...(sgst > 0 ? [{ kind: "SGST", amount: sgst, base: round2(totals.taxableAmount) }] : []),
          ];

    const postRes = await postEvent(
      { tenantId, actor, session },
      {
        type: "sales.invoice.issued",
        docId: String(invoiceDoc._id),
        docNumber: invNumber,
        occurredAt: invoiceDate,
        module: "sales",
        eventId: idempKey,
        payload: {
          version: 1,
          docNumber: invNumber,
          partnerId: String(party.partnerRefId),
          total: round2(totals.taxableAmount + igst + cgst + sgst),
          companyGstin,
          customerGstin,
          supplierState: effectiveSellerState || undefined,
          placeOfSupply: effectiveBuyerPos || undefined,
          exportUnderLut,
          ...(input.lutNumber ? { lutNumber: input.lutNumber.trim() } : {}),
          ...(input.lutValidTo ? { lutValidTo: new Date(input.lutValidTo).toISOString() } : {}),
          lines: invoiceLinesDoc.map((l) => ({
            accountId: String(l.accountId),
            taxable: round2(l.taxableValue),
            description: l.name,
          })),
          taxes: postTaxes,
          ...(totals.tdsAmount > 0
            ? {
                tds: {
                  section: input.tdsSection ?? "194J",
                  amount: round2(totals.tdsAmount),
                  rate: Number(input.tdsRate ?? 0),
                  base: round2(totals.taxableAmount),
                },
              }
            : {}),
        },
      },
    );

    if (postRes.ok === false) {
      throw new SalesEngineError(postRes.code, postRes.detail, 422, { errors: postRes.errors });
    }

    invoiceDoc.journalEntryIds = [postRes.entryId];
    invoiceDoc.postedSnapshot = {
      taxableAmount: round2(totals.taxableAmount),
      totalTax: round2(igst + cgst + sgst),
      tcsAmount: 0,
      tdsAmount: round2(totals.tdsAmount),
      cgst,
      sgst,
      igst,
    };
    await invoiceDoc.save({ session });

    for (const m of billableMeta) {
      m.orderLine.qtyInvoiced = Number(m.orderLine.qtyInvoiced ?? 0) + m.qtyToInvoice;
    }
    const allInvoiced = orderLines.every((l) => Number(l.qtyInvoiced ?? 0) >= Number(l.productQty ?? 0));
    order.salesInvoiceIds = [...(order.salesInvoiceIds ?? []), invoiceDoc._id as mongoose.Types.ObjectId];
    if (allInvoiced) {
      order.invoicingStatus = "invoiced" as any;
      order.status = "invoiced" as any;
    } else {
      order.invoicingStatus = "partially_invoiced" as any;
    }
    await order.save({ session });

    if (input.deferRevenue === true && deferredAcc) {
      const deferredServiceMinor = invoiceLinesDoc.reduce((sum, il, idx) => {
        if (billableMeta[idx].itemMeta.tracked) return sum;
        if (String(il.accountId ?? "") !== String(deferredAcc._id)) return sum;
        return sum + Math.round(Number(il.taxableValue ?? 0) * 100);
      }, 0);
      if (deferredServiceMinor > 0) {
        const { createRevenueScheduleForInvoice } = await import("@/lib/sales/subscriptions");
        await createRevenueScheduleForInvoice({
          tenantId,
          invoiceId: invoiceDoc._id,
          partyId: party.partyId,
          customerId: party.customerId ?? party.partnerRefId,
          docNumber: invNumber,
          totalAmountMinor: deferredServiceMinor,
          startDate: invoiceDate,
          months: 1,
          recognition: "ratable",
          session,
        });
      }
    }

    return {
      invoice: invoiceDoc.toObject(),
      order: order.toObject(),
      journalEntryId: postRes.entryId,
    };
  });

  let einvoiceResult: any;
  if (input.requestIrn) {
    einvoiceResult = await generateSalesEinvoice(tenantId, String(result.invoice._id), {
      generateEway: false,
    }).catch((err) => ({ error: err?.message ?? "IRN generation failed" }));
  }

  return { ...result, ...(einvoiceResult ? { einvoice: einvoiceResult } : {}) };
}

/** A GSP refusal as the routes' error, so the user sees why instead of a 500. */
function gspFailure(err: unknown): never {
  if (err instanceof GspNotConnectedError) throw new SalesEngineError(err.code, err.message, err.status);
  throw new SalesEngineError("GSP_ERROR", err instanceof Error ? err.message : "The GSP did not answer.", 502);
}

/**
 * SAL-03 (`GET /api/v2/sales/orders/[id]/margin`):
 * Computes integer-paise Revenue vs COGS & Margin per line from posted invoices & `StockLedgerMove`s.
 */
export async function getSaleOrderMargin(tenantId: string, orderId: string): Promise<{
  orderId: string;
  orderNumber: string;
  revenueMinor: number;
  cogsMinor: number;
  marginMinor: number;
  marginPct: number;
  lines: Array<{
    lineId: string;
    itemId?: string;
    name: string;
    qtyOrdered: number;
    qtyDelivered: number;
    qtyInvoiced: number;
    revenueMinor: number;
    cogsMinor: number;
    marginMinor: number;
    marginPct: number;
  }>;
}> {
  if (!mongoose.isValidObjectId(orderId)) {
    throw new SalesEngineError("VALIDATION_ERROR", "Invalid sales order id.", 400);
  }
  const order = await SaleOrder.findOne({ _id: orderId, tenantId }).lean<any>();
  if (!order) {
    throw new SalesEngineError("NOT_FOUND", `Sales order "${orderId}" not found.`, 404);
  }

  const [invoices, transfers] = await Promise.all([
    SalesInvoice.find({
      tenantId,
      salesOrderId: order._id,
      status: { $ne: SALES_INVOICE_STATUS.CANCELLED },
    })
      .select("lineItems isCreditNote")
      .lean<any[]>(),
    InventoryTransfer.find({
      tenantId,
      "source.type": "sales.order",
      "source.id": order._id,
      state: "done",
    })
      .select("_id operation")
      .lean<any[]>(),
  ]);

  const transferIds = Array.from(
    new Set([...(order.deliveryTransferIds ?? []).map(String), ...transfers.map((t) => String(t._id))]),
  ).map((id) => new mongoose.Types.ObjectId(id));
  const opByTransfer = new Map(transfers.map((t) => [String(t._id), String(t.operation)]));

  const moves =
    transferIds.length > 0
      ? await StockLedgerMove.find({ tenantId, transferId: { $in: transferIds } })
          .select("itemId transferId valueMinor")
          .lean<any[]>()
      : [];

  const lineBreakdown = (Array.isArray(order.orderLines) ? order.orderLines : []).map((ol: any) => {
    const lineId = String(ol._id);
    const itemId = ol.productId ? String(ol.productId) : undefined;
    let revMinor = 0;
    for (const inv of invoices) {
      const sign = inv.isCreditNote ? -1 : 1;
      for (const li of inv.lineItems ?? []) {
        const matched =
          (li.salesOrderLineId && String(li.salesOrderLineId) === lineId) ||
          (!li.salesOrderLineId && itemId && li.itemId && String(li.itemId) === itemId);
        if (matched) {
          revMinor += sign * toMinor(Number(li.taxableValue ?? li.lineTotal ?? 0));
        }
      }
    }
    const cogsMinor = itemId
      ? moves
          .filter((m) => String(m.itemId) === itemId)
          .reduce((s, m) => s + (opByTransfer.get(String(m.transferId)) === "return_in" ? -1 : 1) * Number(m.valueMinor ?? 0), 0)
      : 0;
    const marginMinor = revMinor - cogsMinor;
    const marginPct = revMinor > 0 ? Math.round((marginMinor / revMinor) * 10000) / 100 : 0;
    return {
      lineId,
      ...(itemId ? { itemId } : {}),
      name: String(ol.name ?? "Line"),
      qtyOrdered: Number(ol.productQty ?? 0),
      qtyDelivered: Number(ol.qtyDelivered ?? 0),
      qtyInvoiced: Number(ol.qtyInvoiced ?? 0),
      revenueMinor: revMinor,
      cogsMinor,
      marginMinor,
      marginPct,
    };
  });

  const revenueMinor = lineBreakdown.reduce((s, l) => s + l.revenueMinor, 0);
  const cogsMinor = lineBreakdown.reduce((s, l) => s + l.cogsMinor, 0);
  const marginMinor = revenueMinor - cogsMinor;
  const marginPct = revenueMinor > 0 ? Math.round((marginMinor / revenueMinor) * 10000) / 100 : 0;

  return {
    orderId: String(order._id),
    orderNumber: String(order.header?.name ?? order._id),
    revenueMinor,
    cogsMinor,
    marginMinor,
    marginPct,
    lines: lineBreakdown,
  };
}

/**
 * SAL-04 (`POST /api/v2/sales/einvoice/[invoiceId]`):
 * Idempotently requests IRN/QR and optional E-Way Bill through the PLT-02 `GspAdapter`.
 */
export async function generateSalesEinvoice(
  tenantId: string,
  invoiceId: string,
  opts: {
    generateEway?: boolean;
    fromPincode?: string;
    toPincode?: string;
    distanceKm?: number;
    transportMode?: "road" | "rail" | "air" | "ship";
    vehicleNumber?: string;
  } = {},
): Promise<{ replayed: boolean; test: boolean; invoice: any; irn: any; eway?: any }> {
  if (!mongoose.isValidObjectId(invoiceId)) {
    throw new SalesEngineError("VALIDATION_ERROR", "Invalid invoice id.", 400);
  }
  const invoice = await SalesInvoice.findOne({ _id: invoiceId, tenantId });
  if (!invoice) {
    throw new SalesEngineError("NOT_FOUND", `Sales invoice "${invoiceId}" not found.`, 404);
  }
  if (invoice.status === SALES_INVOICE_STATUS.DRAFT || invoice.status === SALES_INVOICE_STATUS.CANCELLED) {
    throw new SalesEngineError("INVALID_INVOICE_STATE", "Only saved/posted invoices can generate an IRN.", 409);
  }

  const org = await Organization.findOne({ subdomain: tenantId }).lean<any>();
  const party = await resolveSalesParty(tenantId, invoice.partyId ?? invoice.customerId, { requireCustomerRole: false });
  const sellerGstin = invoice.companyGstin || org?.settings?.gstin;
  if (!sellerGstin) {
    throw new SalesEngineError("SELLER_GSTIN_MISSING", "Add your company's GSTIN in settings before generating an IRN.", 422);
  }
  if (opts.generateEway && !(opts.fromPincode && opts.toPincode && Number(opts.distanceKm) > 0)) {
    throw new SalesEngineError("EWAY_DETAILS_MISSING", "An e-way bill needs the dispatch and delivery pincodes and the distance in km.", 422);
  }
  const buyerGstin = invoice.customerGstin || party.gstin;
  const totalTax = Array.isArray(invoice.taxes?.gstBreakup)
    ? invoice.taxes.gstBreakup.reduce((s: number, g: any) => s + Number(g.amount || 0), 0)
    : 0;

  const irnPayload: GenerateIrnPayload = {
    docId: String(invoice._id),
    invoiceNumber: invoice.number,
    invoiceDate: new Date(invoice.invoiceDate).toISOString().slice(0, 10),
    sellerGstin,
    ...(buyerGstin ? { buyerGstin } : {}),
    totalAmountMinor: toMinor(Number(invoice.totalAmount || 0)),
    taxAmountMinor: toMinor(totalTax),
  };

  const irnRes = await generateIrn(tenantId, irnPayload).catch(gspFailure);
  let ewayRes: any = null;
  if (opts.generateEway) {
    const ewbPayload: GenerateEwayBillPayload = {
      docId: String(invoice._id),
      irn: irnRes.result.irn,
      invoiceNumber: invoice.number,
      fromPincode: opts.fromPincode!,
      toPincode: opts.toPincode!,
      distanceKm: Math.max(1, Number(opts.distanceKm)),
      transportMode: opts.transportMode ?? "road",
      ...(opts.vehicleNumber ? { vehicleNumber: opts.vehicleNumber } : {}),
    };
    ewayRes = await generateEwayBill(tenantId, ewbPayload).catch(gspFailure);
  }

  // Sandbox numbers are kept as a test result; the invoice is not marked as e-invoiced.
  if (!irnRes.test) {
    invoice.eInvoice = true;
    if (ewayRes) invoice.eWaybill = true;
  }
  invoice.einvoice = {
    ...(invoice.einvoice ?? {}),
    status: irnRes.test ? "test" : "generated",
    irn: irnRes.result.irn,
    ackNo: irnRes.result.ackNo,
    ackDate: irnRes.result.ackDate,
    signedQrCode: irnRes.result.signedQrCode,
    ...(ewayRes
      ? {
          ewbNo: ewayRes.result.ewbNo,
          ewbDate: ewayRes.result.ewbDate,
          validUpto: ewayRes.result.validUpto,
        }
      : {}),
  };
  await invoice.save();

  return {
    replayed: irnRes.replayed,
    test: irnRes.test,
    invoice: invoice.toObject(),
    irn: irnRes.result,
    ...(ewayRes ? { eway: ewayRes.result } : {}),
  };
}

/**
 * SAL-04 (`DELETE /api/v2/sales/einvoice/[invoiceId]`):
 * Cancels IRN (within GST 24-hour window) and optionally cancels E-Way Bill through the `GspAdapter`.
 */
export async function cancelSalesEinvoice(
  tenantId: string,
  invoiceId: string,
  opts: { reasonCode?: string; remarks?: string; now?: Date; cancelEwayOnly?: boolean } = {},
): Promise<{ invoice: any; cancelIrn?: any; cancelEway?: any }> {
  const invoice = await SalesInvoice.findOne({ _id: invoiceId, tenantId });
  if (!invoice) {
    throw new SalesEngineError("NOT_FOUND", `Sales invoice "${invoiceId}" not found.`, 404);
  }
  if (!invoice.einvoice?.irn) {
    throw new SalesEngineError("NO_IRN", "Invoice has no generated IRN to cancel.", 422);
  }
  const now = opts.now ?? new Date();
  let cancelEwayOut: any;
  let cancelIrnOut: any;

  if (invoice.einvoice.ewbNo) {
    const ewbCancel: CancelEwayBillPayload = {
      docId: String(invoice._id),
      ewbNo: invoice.einvoice.ewbNo,
      reasonCode: opts.reasonCode ?? "1",
      remarks: opts.remarks,
    };
    cancelEwayOut = (await cancelEwayBill(tenantId, ewbCancel).catch(gspFailure)).result;
  }

  if (!opts.cancelEwayOnly) {
    const ackAt = invoice.einvoice.ackDate ? new Date(invoice.einvoice.ackDate) : null;
    if (ackAt && !Number.isNaN(ackAt.getTime()) && now.getTime() - ackAt.getTime() > IRN_CANCEL_WINDOW_MS) {
      throw new SalesEngineError(
        "IRN_CANCEL_WINDOW_EXPIRED",
        "IRN cannot be cancelled after the 24-hour GST cancellation window.",
        422,
      );
    }
    const irnCancel: CancelIrnPayload = {
      docId: String(invoice._id),
      irn: invoice.einvoice.irn,
      reasonCode: opts.reasonCode ?? "1",
      remarks: opts.remarks,
    };
    cancelIrnOut = (await cancelIrn(tenantId, irnCancel).catch(gspFailure)).result;
    invoice.einvoice.status = "cancelled";
    invoice.einvoice.cancelDate = cancelIrnOut.cancelDate;
  }

  await invoice.save();
  return {
    invoice: invoice.toObject(),
    ...(cancelIrnOut ? { cancelIrn: cancelIrnOut } : {}),
    ...(cancelEwayOut ? { cancelEway: cancelEwayOut } : {}),
  };
}
