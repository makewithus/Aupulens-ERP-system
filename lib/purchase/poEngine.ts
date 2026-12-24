import mongoose, { type ClientSession } from "mongoose";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import { customersNotVendors } from "@/lib/accounting/journalParties";
import PurchaseOrder, { type IPurchaseOrder } from "@/models/finance/PurchaseOrder";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import PurchaseRfq from "@/models/purchase/PurchaseRfq";
import SupplierScore from "@/models/purchase/SupplierScore";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { BUYER_ROLES, KernelError, type KernelActor, type TransitionContext } from "@/lib/kernel/types";
import { createDocument } from "@/lib/kernel";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { loadInventoryItemMeta } from "@/lib/inventory/locations";
import { convertQuantity, ItemMasterError } from "@/lib/masters/itemService";
import { normalizePartyName } from "@/lib/masters/partyService";

/**
 * PRC-01 & PRC-02 (Cross-module 05 pp. 2-4, 7):
 * Requisition, RFQ, Purchase Order lifecycle & commitment tracking, plus event-driven
 * PO `receivedQty`, `status`, and SupplierScore OTIF updates from validated receipts.
 */

export async function assertVendorPartyAllowed(
  tenantId: string,
  partyId: unknown,
  session?: ClientSession | null,
  mustExist = false,
): Promise<void> {
  const missing = () => new KernelError("VALIDATION_ERROR", "Supplier not found among this company's vendors.", { code: "INVALID_VENDOR_PARTY", partyId: String(partyId) });
  if (!partyId || !mongoose.isValidObjectId(String(partyId))) {
    if (mustExist) throw missing();
    return;
  }
  const oid = new mongoose.Types.ObjectId(String(partyId));
  const [vendor, partyVendor, customer] = await Promise.all([
    mongoose.models?.Vendor ? Vendor.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
    mongoose.models?.PartyRole
      ? PartyRole.findOne({ partyId: oid, tenantId, role: "vendor", status: { $ne: "blocked" } })
          .select("_id")
          .session(session ?? null)
          .lean()
      : null,
    mongoose.models?.Customer ? Customer.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
  ]);
  if (mustExist && !customer && !vendor && !partyVendor) throw missing();
  if (customer && !vendor && !partyVendor && (await customersNotVendors(tenantId, [String(oid)])).length) {
    throw new KernelError("VALIDATION_ERROR", "Supplier on procurement documents cannot be a Sales-only customer.", {
      code: "INVALID_VENDOR_PARTY",
      partyId: String(partyId),
    });
  }
}

export function normalizePurchaseOrderLinesAndTotals(lines: any[]) {
  let taxableMinor = 0;
  let taxMinor = 0;

  const normalized = lines.map((raw: any) => {
    const prodOid = raw.productId ?? raw.itemId;
    const productQty = Number(raw.productQty ?? raw.qtyOrdered ?? 1);
    const unitPriceMinor =
      raw.unitPriceMinor !== undefined && raw.unitPriceMinor !== null
        ? Math.round(Number(raw.unitPriceMinor))
        : Math.round(Number(raw.priceUnit ?? 0) * 100);
    const priceUnit = Number((unitPriceMinor / 100).toFixed(4));
    const discountPct = Number(raw.discountPct ?? 0);

    const lineGrossMinor = Math.round(productQty * unitPriceMinor * (1 - discountPct / 100));
    const subMinor =
      raw.priceSubtotal !== undefined && raw.priceSubtotal !== null && raw.unitPriceMinor === undefined && !discountPct
        ? Math.round(Number(raw.priceSubtotal) * 100)
        : lineGrossMinor;

    const taxPctFromIds = Array.isArray(raw.taxIds)
      ? raw.taxIds.reduce((s: number, t: any) => s + (Number(t?.amount ?? t) || 0), 0)
      : 0;
    const gstRate = Number(raw.gstRate ?? taxPctFromIds ?? 0);
    const lineTaxMinor = Math.round((subMinor * gstRate) / 100);

    taxableMinor += subMinor;
    taxMinor += lineTaxMinor;

    return {
      ...raw,
      ...(prodOid ? { productId: prodOid, itemId: raw.itemId ?? prodOid } : {}),
      name: String(raw.name || raw.description || "Purchase item"),
      uom: String(raw.uom || "PCS"),
      productQty,
      priceUnit,
      unitPriceMinor,
      discountPct,
      gstRate,
      priceSubtotal: Number((subMinor / 100).toFixed(2)),
      receivedQty: Number(raw.receivedQty ?? 0),
      billedQty: Number(raw.billedQty ?? 0),
      tolerance: {
        qtyPct: Number(raw.tolerance?.qtyPct ?? 0),
        pricePct: Number(raw.tolerance?.pricePct ?? 2),
      },
    };
  });

  const totalMinor = taxableMinor + taxMinor;
  return {
    normalized,
    totals: {
      amountUntaxed: Number((taxableMinor / 100).toFixed(2)),
      amountTax: Number((taxMinor / 100).toFixed(2)),
      amountTotal: Number((totalMinor / 100).toFixed(2)),
      taxableMinor,
      taxMinor,
      totalMinor,
    },
  };
}

const isBuyer = (actor: KernelActor) => actor.kind === "system" || BUYER_ROLES.includes(actor.role ?? "");

/** Submitting, changing or cancelling a requisition is for the person who raised it, or a buyer. */
export async function assertRequesterOrBuyer(actor: KernelActor, doc: Record<string, any>) {
  if (isBuyer(actor) || String(doc.requestedBy?.id) === actor.id) return;
  throw new KernelError("FORBIDDEN", "Only the person who raised this requisition, or a buyer, can do this.");
}

export function assertRequisitionApprover(actor: KernelActor) {
  if (actor.kind === "system" || ["admin", "master-admin", "finance", "manager"].includes(actor.role ?? "")) return;
  throw new KernelError("FORBIDDEN", `Role "${actor.role ?? "none"}" is not permitted to approve requisitions.`);
}

/** Requisition and RFQ lines: a positive quantity, whole-paise prices, and only this company's items (which fill a missing name and unit). */
async function checkBuyLines(tenantId: string, raw: unknown, priceField: "estUnitPriceMinor" | "targetUnitPriceMinor", session: ClientSession | null) {
  const lines: any[] = Array.isArray(raw) ? raw : [];
  if (!lines.length) throw new KernelError("VALIDATION_ERROR", "Add at least one line.");
  const checked = [];
  for (const [i, line] of lines.entries()) {
    const refuse = (why: string) => new KernelError("VALIDATION_ERROR", `Line ${i + 1}: ${why}`);
    const item = line?.itemId ? await loadInventoryItemMeta(tenantId, String(line.itemId), session) : null;
    if (line?.itemId && !item) throw refuse("item not found.");
    const description = String(line?.description ?? "").trim() || item?.name;
    if (!description) throw refuse("say what is needed.");
    const qty = Number(line.qty);
    if (!(qty > 0) || !Number.isFinite(qty)) throw refuse("quantity must be more than zero.");
    const price = line[priceField] ?? undefined;
    if (price !== undefined && (!Number.isSafeInteger(price) || price < 0)) throw refuse("price must be a whole number of paise, zero or more.");
    checked.push({ ...line, itemId: line.itemId || undefined, description, qty, uom: String(line.uom || item?.baseUom || "PCS"), [priceField]: price });
  }
  return checked;
}

/** The parts of an RFQ a person sends: lines, approved requisitions and invited vendors. */
async function checkRfqInput(tenantId: string, input: Record<string, unknown>, session: ClientSession | null) {
  const out: Record<string, unknown> = {};
  if ("lines" in input) out.lines = await checkBuyLines(tenantId, input.lines, "targetUnitPriceMinor", session);
  if (input.requisitionIds !== undefined) {
    const ids = [...new Set((Array.isArray(input.requisitionIds) ? input.requisitionIds : [input.requisitionIds]).map(String))];
    const approved = ids.every((id) => mongoose.isValidObjectId(id))
      ? await PurchaseRequisition.countDocuments({ _id: { $in: ids }, tenantId, state: "approved" }).session(session)
      : 0;
    if (approved !== ids.length) throw new KernelError("VALIDATION_ERROR", "Quotes can be requested only for approved requisitions that are not ordered yet.");
    out.requisitionIds = ids;
  }
  if (input.invitedPartyIds !== undefined) {
    const ids = [...new Set((Array.isArray(input.invitedPartyIds) ? input.invitedPartyIds : [input.invitedPartyIds]).map(String))];
    for (const id of ids) await assertVendorPartyAllowed(tenantId, id, session, true);
    out.invitedPartyIds = ids;
  }
  return out;
}

export async function beforePatchRequisition(
  patch: Record<string, unknown>,
  existing: Record<string, any>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  await assertRequesterOrBuyer(ctx.actor, existing);
  return "lines" in patch ? { ...patch, lines: await checkBuyLines(ctx.tenantId, patch.lines, "estUnitPriceMinor", ctx.session) } : patch;
}

export async function beforePatchRfq(
  patch: Record<string, unknown>,
  existing: Record<string, any>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  if (!isBuyer(ctx.actor)) throw new KernelError("FORBIDDEN", "Only a buyer can change a request for quotes.");
  if (existing.state !== "draft") throw new KernelError("INVALID_TRANSITION", "A request for quotes can't be changed after it is sent.");
  return checkRfqInput(ctx.tenantId, patch, ctx.session);
}

export async function beforeCreateRequisition(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  if (ctx.actor.kind !== "system" && ctx.actor.role === "auditor") {
    throw new KernelError("FORBIDDEN", "Auditors can read requisitions but not raise them.");
  }
  const lines = await checkBuyLines(ctx.tenantId, input.lines, "estUnitPriceMinor", ctx.session);
  const number = input.number ? String(input.number).trim() : undefined;
  let finalNumber = number;
  if (!finalNumber) {
    const fy = fiscalYearLabel(new Date());
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_req:${fy}`, 1, ctx.session ?? undefined);
    finalNumber = `PR/${fy}/${String(seq).padStart(5, "0")}`;
  }
  // Only these come from the caller: who asked and which orders followed are the server's.
  return {
    ...(input.orgUnitId ? { orgUnitId: input.orgUnitId } : {}),
    ...(input.source ? { source: input.source } : {}),
    lines,
    number: finalNumber,
    requestedBy: { kind: ctx.actor.kind, id: ctx.actor.id, ...(ctx.actor.name ? { name: ctx.actor.name } : {}) },
  };
}

export async function beforeCreateRfq(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  if (!isBuyer(ctx.actor)) throw new KernelError("FORBIDDEN", "Only a buyer can request quotes.");
  // Replies, the winner and the order come only from the actions, never from the caller.
  const checked = await checkRfqInput(ctx.tenantId, { ...input, lines: input.lines }, ctx.session);
  let finalNumber = input.number ? String(input.number).trim() : "";
  if (!finalNumber) {
    const fy = fiscalYearLabel(new Date());
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_rfq:${fy}`, 1, ctx.session ?? undefined);
    finalNumber = `RFQ/${fy}/${String(seq).padStart(5, "0")}`;
  }
  return { ...checked, number: finalNumber };
}

export async function beforeCreatePurchaseOrder(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  const partnerId = input.partyId ?? input.partnerId;
  if (!partnerId) {
    throw new KernelError("VALIDATION_ERROR", "Purchase order requires partnerId / partyId.");
  }
  if (await isKernelModuleEnabled(ctx.tenantId, "procurement")) {
    await assertVendorPartyAllowed(ctx.tenantId, partnerId, ctx.session);
  }

  const rawLines = Array.isArray(input.orderLines ?? input.lines) ? ((input.orderLines ?? input.lines) as any[]) : [];
  const { normalized, totals } = normalizePurchaseOrderLinesAndTotals(rawLines);
  const dateOrder = input.dateOrder ? new Date(String(input.dateOrder)) : new Date();
  let name = input.name ? String(input.name).trim() : "";
  if (!name) {
    const fy = fiscalYearLabel(dateOrder);
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_order:${fy}`, 1, ctx.session ?? undefined);
    name = `PO/${fy}/${String(seq).padStart(5, "0")}`;
  }

  return {
    ...input,
    name,
    partnerId,
    partyId: partnerId,
    dateOrder,
    orderLines: normalized,
    totals: input.totals ?? totals,
  };
}

export async function awardRfqToSupplier(ctx: TransitionContext) {
  const { tenantId, doc, payload, actor, session } = ctx;
  const partyId = String(payload?.partyId || doc.awardedPartyId || "");
  if (!partyId || !mongoose.isValidObjectId(partyId)) {
    throw new KernelError("VALIDATION_ERROR", "Awarding an RFQ requires payload.partyId.");
  }
  await assertVendorPartyAllowed(tenantId, partyId, session, true);

  const reply = (doc.replies ?? []).find((r: any) => String(r.partyId) === partyId);
  if (!reply) {
    throw new KernelError("VALIDATION_ERROR", "Awarded supplier has no recorded reply on this RFQ.");
  }

  const orderLines = (doc.lines ?? []).map((l: any) => {
    const repLine = (reply.lines ?? []).find((rl: any) => String(rl.lineRef) === String(l._id));
    const unitPriceMinor = Number(repLine?.unitPriceMinor ?? l.targetUnitPriceMinor ?? 0);
    return {
      productId: l.itemId ?? new mongoose.Types.ObjectId(),
      itemId: l.itemId,
      name: l.description,
      uom: l.uom || "PCS",
      productQty: l.qty,
      unitPriceMinor,
      priceUnit: unitPriceMinor / 100,
      gstRate: Number(payload?.gstRate ?? 18),
      requisitionLineId: l.requisitionLineId,
    };
  });

  const { doc: poDoc } = await createDocument({
    tenantId,
    docType: "purchase.order",
    actor,
    data: {
      partnerId: partyId,
      partyId,
      rfqId: doc._id,
      requisitionId: doc.requisitionIds?.[0],
      source: "rfq",
      placeOfSupply: payload?.placeOfSupply,
      shipToWarehouseId: payload?.shipToWarehouseId,
      orderLines,
      createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
    },
    idempotencyKey: `rfq-award:${String(doc._id)}`,
    session,
  });

  if (Array.isArray(doc.requisitionIds) && doc.requisitionIds.length > 0) {
    const ordered = await PurchaseRequisition.updateMany(
      { _id: { $in: doc.requisitionIds }, tenantId, state: "approved" },
      { $set: { state: "ordered" }, $addToSet: { orderedPoIds: (poDoc as any)._id } },
      { session: session ?? undefined },
    );
    if (ordered.matchedCount !== doc.requisitionIds.length) {
      throw new KernelError("INVALID_TRANSITION", "A requisition on this RFQ is already ordered or no longer approved.");
    }
  }

  return {
    awardedPartyId: new mongoose.Types.ObjectId(partyId),
    ...(payload?.reason ? { awardReason: String(payload.reason) } : {}),
    poId: (poDoc as any)._id,
  };
}

type VendorIdentity = { ids: unknown[]; name?: string; gstin?: string };

/** Everything that identifies a vendor: the ids of its Vendor, Customer and Party records, its GSTINs and its names. */
async function vendorKeys(tenantId: string, { ids, name, gstin }: VendorIdentity, session: ClientSession | null) {
  const given = ids.filter((x) => x && mongoose.isValidObjectId(String(x))).map(String);
  const byId = { tenantId, _id: { $in: given } };
  const [vendors, customers, parties] = given.length
    ? await Promise.all([
        Vendor.find(byId, "name", { session }).lean<any[]>(),
        Customer.find(byId, "header.name gstin", { session }).lean<any[]>(),
        Party.find(
          { tenantId, $or: [{ _id: { $in: given } }, { "legacyRefs.vendorIds": { $in: given } }, { "legacyRefs.customerIds": { $in: given } }] },
          "legalName displayName gstins.gstin mergedInto legacyRefs",
          { session },
        ).lean<any[]>(),
      ])
    : [[], [], []];
  const allIds = [...given, ...parties.flatMap((x) => [x._id, x.mergedInto, ...(x.legacyRefs?.vendorIds ?? []), ...(x.legacyRefs?.customerIds ?? [])])];
  const gstins = [gstin, ...customers.map((x) => x.gstin), ...parties.flatMap((x) => (x.gstins ?? []).map((g: any) => g.gstin))];
  const names = [name, ...vendors.map((x) => x.name), ...customers.map((x) => x.header?.name), ...parties.flatMap((x) => [x.legalName, x.displayName])];
  return new Set([
    ...allIds.filter(Boolean).map((x) => `id:${String(x)}`),
    ...gstins.filter(Boolean).map((x) => `gstin:${String(x).trim().toUpperCase()}`),
    ...names.map((x) => normalizePartyName(String(x ?? ""))).filter(Boolean).map((x) => `name:${x}`),
  ]);
}

/**
 * True when `vendor` is the order's supplier. The order may hold a Customer, Vendor or Party record of the same
 * supplier, so ids alone don't decide: a shared GSTIN or name matches too.
 */
export async function isPoVendor(tenantId: string, po: { partyId?: unknown; partnerId?: unknown }, vendor: VendorIdentity, session: ClientSession | null = null) {
  const [mine, theirs] = await Promise.all([
    vendorKeys(tenantId, { ids: [po.partyId, po.partnerId] }, session),
    vendorKeys(tenantId, vendor, session),
  ]);
  return [...theirs].some((key) => mine.has(key));
}

async function assertReceiptVendor(tenantId: string, po: any, partyId: unknown, session: ClientSession | null = null) {
  if (!partyId || (await isPoVendor(tenantId, po, { ids: [partyId] }, session))) return;
  throw new KernelError("VALIDATION_ERROR", `Purchase order ${po.name} belongs to another vendor. Choose that order's vendor or another order.`, {
    code: "PO_VENDOR_MISMATCH",
    poId: String(po._id),
  });
}

/** Purchase-order units in one receipt unit of the item. */
async function poUnitsPerReceiptUnit(tenantId: string, itemId: unknown, receiptUom: unknown, poLine: any, session: ClientSession | null = null) {
  const meta = await loadInventoryItemMeta(tenantId, String(itemId), session);
  if (!meta) return 1;
  const from = String(receiptUom || meta.baseUom);
  const to = String(poLine.uom || meta.baseUom);
  // The old order screen has no unit, so its lines hold the schema default "PCS" whatever the product is counted in.
  if (meta.source === "product" && to === "PCS") return 1;
  try {
    return convertQuantity({ base: meta.baseUom, conversions: meta.conversions }, 1, from, to).factor;
  } catch (error) {
    if (!(error instanceof ItemMasterError)) throw error;
    throw new KernelError(
      "VALIDATION_ERROR",
      `${meta.name} is ordered in ${to} but received in ${from}, and the item has no conversion between them. Add the conversion to the item first.`,
      { code: "UOM_CONVERSION_MISSING", from, to },
    );
  }
}

/**
 * A receipt typed on the screen names its order only by number. Links it to the order (so received quantities are
 * tracked) and fills each line's missing cost from the order's net price in INR per receipt unit. Null when no such
 * order exists; refuses an order of another vendor.
 */
export async function linkReceiptToPo<L extends { itemId: unknown; uom?: unknown; unitCostMinor?: unknown }>(
  tenantId: string,
  poName: string,
  lines: L[],
  partyId?: unknown,
) {
  const po = await PurchaseOrder.findOne({ tenantId, name: poName }).lean<any>();
  if (!po) return null;
  await assertReceiptVendor(tenantId, po, partyId);
  // No rate on a foreign order: leave the cost to the item's own rather than booking dollars as rupees.
  const fxRate = (po.currency || "INR") === "INR" ? 1 : Number(po.fxRate) || 0;
  const unused = [...po.orderLines];
  const linked: Array<L & { sourceLineId?: unknown }> = [];
  for (const line of lines) {
    const sameItem = (ol: any) => [ol.itemId, ol.productId].some((x) => x && String(x) === String(line.itemId));
    const i = unused.findIndex(sameItem);
    const poLine = i >= 0 ? unused.splice(i, 1)[0] : po.orderLines.find(sameItem);
    if (!poLine) {
      linked.push(line);
      continue;
    }
    const factor = await poUnitsPerReceiptUnit(tenantId, line.itemId, line.uom, poLine);
    // shortcut: whole paise per receipt unit, store the line value instead if items cheaper than a few paise are bought
    const cost = Math.round((poLine.unitPriceMinor ?? Number(poLine.priceUnit) * 100) * (1 - (Number(poLine.discountPct) || 0) / 100) * fxRate * factor);
    linked.push({ ...line, sourceLineId: poLine._id, ...(line.unitCostMinor === undefined && cost > 0 ? { unitCostMinor: cost } : {}) });
  }
  return { source: { type: "purchase.order", id: po._id, number: po.name }, lines: linked };
}

/**
 * PRC-02 (Cross-module 05 p. 3): Event-driven projection on PO lines whenever an inventory receipt
 * or vendor return linked via `source: { type: "purchase.order", id }` completes validation.
 */
export async function recordPurchaseReceiptOnPo(
  tenantId: string,
  transferDoc: {
    _id: unknown;
    operation: string;
    partyId?: unknown;
    doneAt?: Date;
    source?: { type?: string; id?: unknown };
  },
  validatedLines: Array<{ itemId?: unknown; uom?: string; sourceLineId?: unknown; qtyDone?: number; qtyDemand?: number; overReceiptApproved?: boolean }>,
  session: ClientSession | null,
): Promise<void> {
  if (transferDoc.source?.type !== "purchase.order" || !transferDoc.source?.id) return;
  if (transferDoc.operation !== "receipt" && transferDoc.operation !== "return_out") return;

  const poId = String(transferDoc.source.id);
  if (!mongoose.isValidObjectId(poId)) return;

  const po = await PurchaseOrder.findOne({ _id: poId, tenantId }).session(session ?? null);
  if (!po) {
    throw new KernelError("DOC_NOT_FOUND", `Source purchase order ${poId} not found.`);
  }
  if (po.status === DOCUMENT_STATUS.CANCELLED) {
    throw new KernelError("INVALID_TRANSITION", `Purchase order ${po.name} is cancelled.`);
  }

  if (transferDoc.operation === "receipt") await assertReceiptVendor(tenantId, po, transferDoc.partyId, session);

  const sign = transferDoc.operation === "receipt" ? 1 : -1;
  const doneAt = transferDoc.doneAt ? new Date(transferDoc.doneAt) : new Date();

  for (const l of validatedLines) {
    const receiptQty = Number(l.qtyDone || l.qtyDemand || 0);
    if (!(receiptQty > 0)) continue;

    const poLine =
      (l.sourceLineId && po.orderLines.find((ol) => ol._id && String(ol._id) === String(l.sourceLineId))) ||
      po.orderLines.find((ol) => String(ol.itemId ?? ol.productId) === String(l.itemId));

    if (!poLine) continue;
    const qty = receiptQty * (await poUnitsPerReceiptUnit(tenantId, l.itemId, l.uom, poLine, session));

    const nextReceived = Number((Number(poLine.receivedQty || 0) + sign * qty).toFixed(6));
    const maxAllowed = Number(poLine.productQty || 0) * (1 + Number(poLine.tolerance?.qtyPct ?? 0) / 100);
    if (sign > 0 && nextReceived > maxAllowed && !l.overReceiptApproved) {
      throw new KernelError(
        "GUARD_FAILED",
        `OVER_RECEIPT: received ${nextReceived} exceeds PO ordered ${poLine.productQty} (+${poLine.tolerance?.qtyPct ?? 0}%).`,
        { code: "OVER_RECEIPT", poId, ordered: poLine.productQty, nextReceived },
      );
    }
    poLine.receivedQty = Math.max(0, nextReceived);
  }

  const allReceived = po.orderLines.length > 0 && po.orderLines.every((ol) => Number(ol.receivedQty || 0) >= Number(ol.productQty || 0));
  const someReceived = po.orderLines.some((ol) => Number(ol.receivedQty || 0) > 0);
  if (allReceived) {
    po.status = "received";
  } else if (someReceived) {
    po.status = "partially_received";
  } else {
    po.status = DOCUMENT_STATUS.APPROVED;
  }

  const xferOid = new mongoose.Types.ObjectId(String(transferDoc._id));
  const existingXfers = new Set((po.stockTransferIds ?? []).map(String));
  if (!existingXfers.has(String(xferOid))) {
    po.stockTransferIds = [...(po.stockTransferIds ?? []), xferOid];
  }
  await po.save({ session: session ?? undefined });

  // Update supplier OTIF scorecard cleanly inside the receipt transaction
  const supplierPartyId = po.partyId ?? po.partnerId;
  if (transferDoc.operation === "receipt" && supplierPartyId) {
    const due = po.expectedDeliveryDate ? new Date(po.expectedDeliveryDate) : new Date(new Date(po.dateOrder).getTime() + 14 * 86400_000);
    const onTime = doneAt <= due ? 1 : 0;
    const score = await SupplierScore.findOne({ tenantId, partyId: supplierPartyId, period: "overall" }).session(session ?? null);
    if (!score) {
      const leadDays = Math.max(0, Math.round((doneAt.getTime() - new Date(po.dateOrder).getTime()) / 86400_000));
      await SupplierScore.create(
        [
          {
            tenantId,
            partyId: supplierPartyId,
            period: "overall",
            totalPos: 1,
            onTimeReceipts: onTime,
            otifPct: onTime ? 100 : 0,
            avgLeadTimeDays: leadDays,
            totalSpendMinor: po.totals?.totalMinor ?? Math.round(Number(po.totals?.amountTotal || 0) * 100),
          },
        ],
        { session: session ?? undefined },
      );
    } else {
      const totalPos = score.totalPos + 1;
      const onTimeReceipts = score.onTimeReceipts + onTime;
      const leadDays = Math.max(0, Math.round((doneAt.getTime() - new Date(po.dateOrder).getTime()) / 86400_000));
      score.totalPos = totalPos;
      score.onTimeReceipts = onTimeReceipts;
      score.otifPct = Number(((onTimeReceipts / totalPos) * 100).toFixed(2));
      score.avgLeadTimeDays = Number((((score.avgLeadTimeDays * (totalPos - 1)) + leadDays) / totalPos).toFixed(1));
      await score.save({ session: session ?? undefined });
    }
  }
}

export async function recordRfqReplyEffect(ctx: TransitionContext) {
  const { doc, payload, tenantId, session } = ctx;
  const partyId = String(payload?.partyId || "");
  if (!partyId || !mongoose.isValidObjectId(partyId)) {
    throw new KernelError("VALIDATION_ERROR", "RFQ reply requires partyId.");
  }
  await assertVendorPartyAllowed(tenantId, partyId, session, true);

  const rawLines = Array.isArray(payload?.lines) ? (payload.lines as any[]) : [];
  if (rawLines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "RFQ reply requires quoted lines.");
  }
  const priceOf = (rl: any) => Math.round(Number(rl?.unitPriceMinor ?? Number(rl?.unitPrice ?? NaN) * 100));
  // Every line needs its own price: awarding a line without one would order it at the target price, or at zero.
  for (const line of doc.lines ?? []) {
    const quoted = rawLines.filter((rl) => String(rl?.lineRef) === String(line._id));
    if (quoted.length !== 1 || !Number.isSafeInteger(priceOf(quoted[0])) || priceOf(quoted[0]) < 0) {
      throw new KernelError("VALIDATION_ERROR", `Enter one quoted price for "${line.description}".`);
    }
  }
  if (rawLines.length !== (doc.lines ?? []).length) {
    throw new KernelError("VALIDATION_ERROR", "The quote has a line that is not on this RFQ.");
  }

  const normalizedReply = {
    partyId: new mongoose.Types.ObjectId(partyId),
    lines: rawLines.map((rl) => ({
      lineRef: new mongoose.Types.ObjectId(String(rl.lineRef)),
      unitPriceMinor: priceOf(rl),
      leadTimeDays: Math.max(0, Number(rl.leadTimeDays ?? 7) || 0),
    })),
    terms: payload?.terms ? String(payload.terms) : undefined,
    receivedAt: new Date(),
    ...(payload?.docBlobId && mongoose.isValidObjectId(String(payload.docBlobId))
      ? { docBlobId: new mongoose.Types.ObjectId(String(payload.docBlobId)) }
      : {}),
  };

  const prev = Array.isArray(doc.replies) ? doc.replies.filter((r: any) => String(r.partyId) !== partyId) : [];
  await PurchaseRfq.updateOne(
    { _id: doc._id, tenantId },
    { $set: { replies: [...prev, normalizedReply] } },
    { session: session ?? undefined },
  );
  return { replies: [...prev, normalizedReply] };
}
