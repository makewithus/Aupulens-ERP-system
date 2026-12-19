import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder, { type IPurchaseOrder } from "@/models/finance/PurchaseOrder";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { postEvent, type Actor } from "@/lib/accounting/postEvent";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { normalizeIndianState } from "@/lib/constants/indianStates";
import { loadInventoryItemMeta } from "@/lib/inventory/locations";
import { resolveInventoryGlAccounts } from "@/lib/inventory/transferEngine";
import { syncQuantSlice } from "@/lib/inventory/valuation";
import { splitMinorExact } from "@/lib/inventory/landedCost";

/**
 * PRC-03 & PRC-04 (Cross-module 05 pp. 3-4, 7; §67.16.3 PU-01..03, GT-PRC-1, GT-PUR-P02):
 * Line-level three-way match (Receipt, Quantity, Price, Tax) and transactional `purchase.bill.approved`
 * posting that clears GRNI and splits price variance between on-hand Inventory layers & COGS.
 */

export type MatchHoldReason =
  | "NO_MATCHED_PO_LINE"
  | "NO_DONE_RECEIPT"
  | "QTY_EXCEEDS_RECEIVED"
  | "PRICE_VARIANCE_EXCEEDS_TOLERANCE"
  | "TAX_SPLIT_MISMATCH";

export interface BillLineThreeWayMatch {
  lineIndex: number;
  productId: string;
  description: string;
  poLineId?: string;
  billedQty: number;
  orderedQty: number;
  receivedQty: number;
  previouslyBilledQty: number;
  availableToBillQty: number;
  billUnitPriceMinor: number;
  poUnitPriceMinor: number;
  priceVariancePct: number;
  priceVarianceMinor: number;
  receiptMoveIds: string[];
  passed: boolean;
  reasons: MatchHoldReason[];
}

export interface ThreeWayMatchResult {
  billId: string;
  poId?: string;
  poNumber?: string;
  matched: boolean;
  status: "matched" | "hold";
  holds: MatchHoldReason[];
  lines: BillLineThreeWayMatch[];
}

export class ProcurementMatchError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ProcurementMatchError";
  }
}

async function resolveTargetPoForBill(
  tenantId: string,
  bill: any,
  session?: ClientSession | null,
): Promise<IPurchaseOrder | null> {
  if (bill.purchaseOrderId && mongoose.isValidObjectId(String(bill.purchaseOrderId))) {
    const byId = await PurchaseOrder.findOne({ _id: bill.purchaseOrderId, tenantId }).session(session ?? null);
    if (byId) return byId;
  }
  if (bill.poReference) {
    const byName = await PurchaseOrder.findOne({ tenantId, name: String(bill.poReference).trim() }).session(session ?? null);
    if (byName) return byName;
  }
  const supplier = bill.vendorId ?? bill.partnerId;
  if (supplier && mongoose.isValidObjectId(String(supplier))) {
    const prodIds = (bill.invoiceLines ?? []).map((l: any) => l.productId).filter(Boolean);
    if (prodIds.length > 0) {
      const candidate = await PurchaseOrder.findOne({
        tenantId,
        $or: [{ partnerId: supplier }, { partyId: supplier }],
        status: { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.DRAFT] },
        "orderLines.productId": { $in: prodIds },
      })
        .sort({ createdAt: -1 })
        .session(session ?? null);
      if (candidate) return candidate;
    }
  }
  return null;
}

export async function getPoMatchSnapshot(tenantId: string, poId: string) {
  const po = await PurchaseOrder.findOne({ _id: poId, tenantId }).lean<any>();
  if (!po) throw new ProcurementMatchError(404, "PO_NOT_FOUND", "Purchase order not found.");

  const bills = await Invoice.find({
    tenantId,
    moveType: "in_invoice",
    $or: [{ purchaseOrderId: po._id }, { poReference: po.name }],
    state: { $ne: DOCUMENT_STATUS.CANCELLED },
  })
    .select("_id name state amountTotal poMatchStatus invoiceLines")
    .lean<any[]>();

  const transfers = await InventoryTransfer.find({
    tenantId,
    "source.type": "purchase.order",
    "source.id": po._id,
  })
    .select("_id number state operation doneAt")
    .lean<any[]>();

  return {
    poId: String(po._id),
    poNumber: po.name,
    status: po.status,
    lines: (po.orderLines ?? []).map((l: any) => ({
      lineId: String(l._id),
      itemId: String(l.itemId ?? l.productId),
      name: l.name,
      uom: l.uom || "PCS",
      qtyOrdered: Number(l.productQty || 0),
      qtyReceived: Number(l.receivedQty || 0),
      qtyBilled: Number(l.billedQty || 0),
      unitPriceMinor: Number(l.unitPriceMinor ?? Math.round(Number(l.priceUnit || 0) * 100)),
      remainingToReceive: Math.max(0, Number(l.productQty || 0) - Number(l.receivedQty || 0)),
      remainingToBill: Math.max(0, Number(l.receivedQty || 0) - Number(l.billedQty || 0)),
      matched: Number(l.receivedQty || 0) > 0 && Number(l.billedQty || 0) <= Number(l.receivedQty || 0),
    })),
    receipts: transfers,
    bills,
  };
}

export async function matchVendorBillToPo(
  tenantId: string,
  billOrId: string | Record<string, any>,
  opts: { raiseAttentionOnHold?: boolean; session?: ClientSession | null } = {},
): Promise<ThreeWayMatchResult> {
  const bill =
    typeof billOrId === "string"
      ? await Invoice.findOne({ _id: billOrId, tenantId }).session(opts.session ?? null).lean<any>()
      : billOrId;
  if (!bill) throw new ProcurementMatchError(404, "BILL_NOT_FOUND", "Vendor bill not found.");

  const po = await resolveTargetPoForBill(tenantId, bill, opts.session);
  if (!po) {
    return {
      billId: String(bill._id),
      matched: false,
      status: "hold",
      holds: ["NO_MATCHED_PO_LINE"],
      lines: (bill.invoiceLines ?? []).map((l: any, idx: number) => ({
        lineIndex: idx,
        productId: String(l.productId || ""),
        description: l.name || "",
        billedQty: Number(l.quantity || 0),
        orderedQty: 0,
        receivedQty: 0,
        previouslyBilledQty: 0,
        availableToBillQty: 0,
        billUnitPriceMinor: Math.round(Number(l.priceUnit || 0) * 100),
        poUnitPriceMinor: 0,
        priceVariancePct: 0,
        priceVarianceMinor: 0,
        receiptMoveIds: [],
        passed: false,
        reasons: ["NO_MATCHED_PO_LINE"],
      })),
    };
  }

  const doneTransfers = await InventoryTransfer.find({
    tenantId,
    "source.type": "purchase.order",
    "source.id": po._id,
    operation: "receipt",
    state: "done",
  })
    .select("_id")
    .session(opts.session ?? null)
    .lean<Array<{ _id: unknown }>>();
  const transferIds = doneTransfers.map((t) => t._id);
  const receiptMoves = transferIds.length
    ? await StockLedgerMove.find({ tenantId, transferId: { $in: transferIds } })
        .sort({ at: 1, _id: 1 })
        .session(opts.session ?? null)
        .lean<any[]>()
    : [];

  // Optional GST split check when state metadata present
  const supState = bill.supplierState ? normalizeIndianState(String(bill.supplierState)) : "";
  const posState = (bill.placeOfSupply ?? po.placeOfSupply) ? normalizeIndianState(String(bill.placeOfSupply ?? po.placeOfSupply)) : "";
  let taxHold = false;
  if (supState && posState && Array.isArray((bill as any).taxes)) {
    const intra = supState === posState;
    const taxKinds = new Set(((bill as any).taxes as any[]).map((t) => String(t.kind || "").toUpperCase()));
    if (intra && taxKinds.has("IGST")) taxHold = true;
    if (!intra && (taxKinds.has("CGST") || taxKinds.has("SGST"))) taxHold = true;
  }

  const lineResults: BillLineThreeWayMatch[] = [];
  const allHolds = new Set<MatchHoldReason>();

  for (let i = 0; i < (bill.invoiceLines ?? []).length; i++) {
    const bLine = bill.invoiceLines[i];
    const pId = String(bLine.productId || "");
    const poLine =
      (bLine.poLineId && po.orderLines.find((ol) => String(ol._id) === String(bLine.poLineId))) ||
      po.orderLines.find((ol) => String(ol.itemId ?? ol.productId) === pId);

    const billUnitMinor = Math.round(Number(bLine.priceUnit || 0) * 100);
    const billedQty = Number(bLine.quantity || 0);

    if (!poLine) {
      const reasons: MatchHoldReason[] = ["NO_MATCHED_PO_LINE"];
      allHolds.add("NO_MATCHED_PO_LINE");
      lineResults.push({
        lineIndex: i,
        productId: pId,
        description: bLine.name || "",
        billedQty,
        orderedQty: 0,
        receivedQty: 0,
        previouslyBilledQty: 0,
        availableToBillQty: 0,
        billUnitPriceMinor: billUnitMinor,
        poUnitPriceMinor: 0,
        priceVariancePct: 0,
        priceVarianceMinor: 0,
        receiptMoveIds: [],
        passed: false,
        reasons,
      });
      continue;
    }

    const poUnitMinor = Number(poLine.unitPriceMinor ?? Math.round(Number(poLine.priceUnit || 0) * 100));
    const orderedQty = Number(poLine.productQty || 0);
    const receivedQty = Number(poLine.receivedQty || 0);
    const prevBilled = Number(poLine.billedQty || 0);
    const qtyTolPct = Number(poLine.tolerance?.qtyPct ?? 0);
    const priceTolPct = Number(poLine.tolerance?.pricePct ?? 2);
    const availableToBill = Math.max(0, Number((receivedQty - prevBilled).toFixed(6)));
    const allowedQty = Number((availableToBill + (orderedQty * qtyTolPct) / 100).toFixed(6));

    const reasons: MatchHoldReason[] = [];
    if (receivedQty <= 0) reasons.push("NO_DONE_RECEIPT");
    if (billedQty > allowedQty + 1e-6) reasons.push("QTY_EXCEEDS_RECEIVED");

    const priceVarianceMinor = Math.round((billUnitMinor - poUnitMinor) * billedQty);
    const priceVariancePct = poUnitMinor > 0 ? Number(((Math.abs(billUnitMinor - poUnitMinor) / poUnitMinor) * 100).toFixed(4)) : 0;
    if (priceVariancePct > priceTolPct + 1e-6) reasons.push("PRICE_VARIANCE_EXCEEDS_TOLERANCE");
    if (taxHold) reasons.push("TAX_SPLIT_MISMATCH");

    for (const r of reasons) allHolds.add(r);

    const matchingMoves = receiptMoves.filter(
      (m) => String(m.itemId) === String(poLine.itemId ?? poLine.productId),
    );

    lineResults.push({
      lineIndex: i,
      productId: pId,
      description: bLine.name || poLine.name,
      poLineId: String(poLine._id),
      billedQty,
      orderedQty,
      receivedQty,
      previouslyBilledQty: prevBilled,
      availableToBillQty: availableToBill,
      billUnitPriceMinor: billUnitMinor,
      poUnitPriceMinor: poUnitMinor,
      priceVariancePct,
      priceVarianceMinor,
      receiptMoveIds: matchingMoves.map((m) => String(m._id)),
      passed: reasons.length === 0,
      reasons,
    });
  }

  const matched = allHolds.size === 0;
  if (!matched && opts.raiseAttentionOnHold) {
    const holdsArr = [...allHolds];
    await AiAttentionItem.findOneAndUpdate(
      { tenantId, dedupeKey: `po_match_hold:${String(bill._id)}` },
      {
        $set: {
          tenantId,
          workflowId: "buyer",
          kind: "exception",
          module: "procurement",
          subject: { type: "purchase.bill", id: String(bill._id), label: String(bill.name || po.name) },
          severity: "warn",
          priority: "high",
          what: `3-way match hold on bill ${bill.name || String(bill._id)} (${po.name})`,
          why: `Hold reasons: ${holdsArr.join(", ")}`,
          status: "open",
        },
      },
      { upsert: true },
    ).catch(() => null);
  }

  return {
    billId: String(bill._id),
    poId: String(po._id),
    poNumber: po.name,
    matched,
    status: matched ? "matched" : "hold",
    holds: [...allHolds],
    lines: lineResults,
  };
}

/**
 * PRC-04 (Cross-module 05 pp. 4-5, GT-PRC-1, §67.16.3 GT-PUR-P02):
 * Approves a vendor bill cleanly inside a single MongoDB transaction:
 * - Runs 3-way match when linked to a PurchaseOrder (blocks with 422 on holds unless overridden)
 * - Clears GRNI on stock lines at receipt cost and splits price variance between on-hand ValuationLayers
 *   (keeping INV-GL exact) and COGS / price variance account for already-consumed stock
 * - Emits `purchase.bill.approved` through `postEvent` and increments `PurchaseOrder.orderLines[].billedQty`.
 */
export async function approveMatchedVendorBill(input: {
  tenantId: string;
  billId: string;
  actor: Actor;
  overrideHold?: boolean;
  overrideReason?: string;
  tds?: { section?: string; rate?: number; amount?: number };
  date?: Date | string;
  idempotencyKey?: string;
}) {
  const { tenantId, billId, actor } = input;
  const billPre = await Invoice.findOne({ _id: billId, tenantId }).lean<any>();
  if (!billPre) throw new ProcurementMatchError(404, "BILL_NOT_FOUND", "Vendor bill not found.");
  if (billPre.moveType !== "in_invoice") {
    throw new ProcurementMatchError(422, "NOT_A_BILL", "Only vendor bills (in_invoice) can be approved via this flow.");
  }
  if (billPre.state === DOCUMENT_STATUS.POSTED) {
    throw new ProcurementMatchError(409, "ALREADY_POSTED", "Vendor bill is already posted.");
  }
  if (billPre.createdBy && actor.kind === "user" && String(billPre.createdBy) === actor.id) {
    throw new ProcurementMatchError(
      403,
      "SOD_VIOLATION",
      "Maker-checker violation: bill creator cannot approve the same vendor bill.",
    );
  }

  const poPre = await resolveTargetPoForBill(tenantId, billPre);
  let preMatch: ThreeWayMatchResult | null = null;
  if (poPre) {
    preMatch = await matchVendorBillToPo(tenantId, billPre, { raiseAttentionOnHold: !input.overrideHold });
    if (!preMatch.matched && !input.overrideHold) {
      await Invoice.updateOne(
        { _id: billPre._id, tenantId },
        { $set: { poMatchStatus: "hold", poMatchDetails: preMatch, discrepancyNotes: preMatch.holds.join(", ") } },
      );
      throw new ProcurementMatchError(
        422,
        "THREE_WAY_MATCH_HOLD",
        `3-way match failed (${preMatch.holds.join(", ")}); bill held for review.`,
        preMatch,
      );
    }
  }

  const txResult = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const bill = await Invoice.findOne({ _id: billId, tenantId }).session(session);
    if (!bill) throw new ProcurementMatchError(404, "BILL_NOT_FOUND", "Vendor bill not found.");
    if (bill.state === DOCUMENT_STATUS.POSTED) {
      throw new ProcurementMatchError(409, "ALREADY_POSTED", "Vendor bill is already posted.");
    }
    if (bill.createdBy && actor.kind === "user" && String(bill.createdBy) === actor.id) {
      throw new ProcurementMatchError(
        403,
        "SOD_VIOLATION",
        "Maker-checker violation: bill creator cannot approve the same vendor bill.",
      );
    }

    const po = await resolveTargetPoForBill(tenantId, bill, session);
    const match = po ? await matchVendorBillToPo(tenantId, bill, { raiseAttentionOnHold: false, session }) : null;
    if (match && !match.matched && !input.overrideHold) {
      throw new ProcurementMatchError(
        422,
        "THREE_WAY_MATCH_HOLD",
        `3-way match failed (${match.holds.join(", ")}); bill held.`,
        match,
      );
    }

    const [grniAcc, defaultExpAcc, defaultCogsAcc] = await Promise.all([
      getRoleAccount(tenantId, "grni", { session }).catch(() => null),
      getRoleAccount(tenantId, "default_expense", { session }).catch(() => null),
      getRoleAccount(tenantId, "cogs", { session }).catch(() => null),
    ]);

    const costOfMaterialsAcc =
      (await Account.findOne({ tenantId, accountClass: "material_cost", isPosting: { $ne: false } })
        .select("_id")
        .session(session)
        .lean<any>()) ?? defaultCogsAcc;

    const postingLines: Array<{ accountId: string; taxable: number; description: string; dims?: Record<string, string> }> = [];
    const varianceLines: Array<{ accountId: string; amount: number; description: string; dims?: Record<string, string> }> = [];
    const taxEntries: Array<{ kind: "CGST" | "SGST" | "IGST"; amount: number; rate?: number; base?: number; itcEligible: boolean; expenseAccountId?: string }> = [];

    const supState = bill.supplierState ? normalizeIndianState(String(bill.supplierState)) : "";
    const posState = (bill.placeOfSupply ?? po?.placeOfSupply) ? normalizeIndianState(String(bill.placeOfSupply ?? po?.placeOfSupply)) : "";
    const isIntra = !supState || !posState ? true : supState === posState;

    const occurredAt = input.date ? new Date(input.date) : new Date(bill.invoiceDate || Date.now());
    let totalTaxMinor = 0;
    let totalTaxableMinor = 0;

    for (let i = 0; i < (bill.invoiceLines ?? []).length; i++) {
      const bLine = bill.invoiceLines[i] as any;
      const mLine = match?.lines.find((ml) => ml.lineIndex === i);
      const qty = Number(bLine.quantity || 0);
      const billUnitMinor = Math.round(Number(bLine.priceUnit || 0) * 100);
      const lineSubMinor =
        bLine.priceSubtotal !== undefined && Number(bLine.priceSubtotal) > 0
          ? Math.round(Number(bLine.priceSubtotal) * 100)
          : Math.round(qty * billUnitMinor);

      totalTaxableMinor += lineSubMinor;

      const gstRate = Number(bLine.taxRate ?? (po?.orderLines.find((ol) => String(ol._id) === mLine?.poLineId)?.gstRate) ?? 0);
      const itcEligible = Boolean(bill.gstInputEligible ?? true) && !bLine.itcBlocked17_5;
      const blockedAccId = bLine.accountId ? String(bLine.accountId) : defaultExpAcc ? String(defaultExpAcc._id) : undefined;

      if (gstRate > 0 && lineSubMinor > 0) {
        const lineTaxMinor = Math.round((lineSubMinor * gstRate) / 100);
        totalTaxMinor += lineTaxMinor;
        if (isIntra) {
          const half = Math.floor(lineTaxMinor / 2);
          const other = lineTaxMinor - half;
          if (half > 0) {
            taxEntries.push({
              kind: "CGST",
              amount: Number((half / 100).toFixed(2)),
              itcEligible,
              ...(blockedAccId ? { expenseAccountId: blockedAccId } : {}),
            });
          }
          if (other > 0) {
            taxEntries.push({
              kind: "SGST",
              amount: Number((other / 100).toFixed(2)),
              itcEligible,
              ...(blockedAccId ? { expenseAccountId: blockedAccId } : {}),
            });
          }
        } else {
          taxEntries.push({
            kind: "IGST",
            amount: Number((lineTaxMinor / 100).toFixed(2)),
            itcEligible,
            ...(blockedAccId ? { expenseAccountId: blockedAccId } : {}),
          });
        }
      }

      if (mLine && mLine.receiptMoveIds.length > 0 && grniAcc) {
        // Clear GRNI based on actual receipt move valuation cost
        const moveOids = mLine.receiptMoveIds.map((id) => new mongoose.Types.ObjectId(id));
        const moves = await StockLedgerMove.find({ _id: { $in: moveOids }, tenantId }).session(session).lean<any[]>();
        const recQtySum = moves.reduce((s, m) => s + Number(m.qty || 0), 0);
        const recValSum = moves.reduce((s, m) => s + Number(m.valueMinor || 0), 0);
        const recUnitMinor = recQtySum > 0 ? Math.round(recValSum / recQtySum) : mLine.poUnitPriceMinor;

        const grniMinor = Math.round(qty * recUnitMinor);
        const varianceMinor = lineSubMinor - grniMinor;

        bLine.poLineId = new mongoose.Types.ObjectId(mLine.poLineId);
        bLine.receiptMoveIds = moveOids;
        bLine.grniClearedMinor = grniMinor;
        bLine.priceVarianceMinor = varianceMinor;

        if (grniMinor > 0) {
          postingLines.push({
            accountId: String(grniAcc._id),
            taxable: Number((grniMinor / 100).toFixed(2)),
            description: `GRNI clearing ${bLine.name || po?.name || ""}`,
            dims: bLine.dims,
          });
        }

        if (varianceMinor !== 0) {
          const openLayers = await ValuationLayer.find({
            tenantId,
            moveId: { $in: moveOids },
            qtyRemaining: { $gt: 0 },
          })
            .sort({ at: 1, _id: 1 })
            .session(session)
            .lean<any[]>();

          const openQtyRemaining = openLayers.reduce((s, l) => s + Number(l.qtyRemaining || 0), 0);
          const qtyOnHand = Math.min(qty, openQtyRemaining);
          let onHandVarMinor = qty > 0 ? Math.round((varianceMinor * qtyOnHand) / qty) : 0;
          let consumedVarMinor = varianceMinor - onHandVarMinor;

          // Update open ValuationLayers + StockQuant atomically so INV-GL ties out 100%
          if (onHandVarMinor !== 0 && openLayers.length > 0) {
            const weights = openLayers.map((l) => Number(l.qtyRemaining || 0));
            const absShares = splitMinorExact(Math.abs(onHandVarMinor), weights);
            let appliedTotal = 0;

            for (let li = 0; li < openLayers.length; li++) {
              const lyr = openLayers[li];
              const rawDelta = onHandVarMinor > 0 ? absShares[li] : -absShares[li];
              const boundedDelta = rawDelta < 0 ? Math.max(-Number(lyr.valueRemainingMinor || 0), rawDelta) : rawDelta;
              if (boundedDelta === 0) continue;

              const nextVal = Number(lyr.valueRemainingMinor || 0) + boundedDelta;
              const nextUnit = Number(lyr.qtyRemaining) > 0 ? Math.round(nextVal / Number(lyr.qtyRemaining)) : lyr.unitCostMinor;
              await ValuationLayer.updateOne(
                { _id: lyr._id, tenantId },
                {
                  $set: { valueRemainingMinor: nextVal, unitCostMinor: nextUnit },
                  $push: {
                    revaluations: {
                      at: occurredAt,
                      deltaMinor: boundedDelta,
                      reason: `po_bill_variance:${bill.name}`,
                      moveId: lyr.moveId,
                    },
                  },
                },
                { session: session ?? undefined },
              );
              await syncQuantSlice(
                { tenantId, itemId: lyr.itemId, warehouseId: lyr.warehouseId, locationId: lyr.locationId },
                session,
              );
              appliedTotal += boundedDelta;
            }
            consumedVarMinor = varianceMinor - appliedTotal;
            onHandVarMinor = appliedTotal;
          }

          const itemMeta = bLine.productId ? await loadInventoryItemMeta(tenantId, String(bLine.productId), session) : null;
          const glAccounts = itemMeta
            ? await resolveInventoryGlAccounts(tenantId, itemMeta, "cogs", session)
            : {
                inventory: String(
                  ((await Account.findOne({ tenantId, accountClass: "inventory", isPosting: { $ne: false } }).select("_id").session(session).lean<any>())?._id) ||
                    bLine.accountId ||
                    defaultExpAcc?._id,
                ),
                cogs: String(costOfMaterialsAcc?._id || defaultExpAcc?._id),
              };

          if (onHandVarMinor > 0) {
            postingLines.push({
              accountId: glAccounts.inventory,
              taxable: Number((onHandVarMinor / 100).toFixed(2)),
              description: `Price variance on stock ${bLine.name || ""}`,
              dims: bLine.dims,
            });
          } else if (onHandVarMinor < 0) {
            varianceLines.push({
              accountId: glAccounts.inventory,
              amount: Number((onHandVarMinor / 100).toFixed(2)),
              description: `Price variance on stock ${bLine.name || ""}`,
              dims: bLine.dims,
            });
          }

          if (consumedVarMinor > 0) {
            postingLines.push({
              accountId: String(costOfMaterialsAcc?._id || glAccounts.cogs),
              taxable: Number((consumedVarMinor / 100).toFixed(2)),
              description: `Price variance on consumed stock ${bLine.name || ""}`,
              dims: bLine.dims,
            });
          } else if (consumedVarMinor < 0) {
            varianceLines.push({
              accountId: String(costOfMaterialsAcc?._id || glAccounts.cogs),
              amount: Number((consumedVarMinor / 100).toFixed(2)),
              description: `Price variance on consumed stock ${bLine.name || ""}`,
              dims: bLine.dims,
            });
          }
        }
      } else {
        // Non-stock expense/service line
        const expId = bLine.accountId ? String(bLine.accountId) : String(defaultExpAcc?._id || "");
        if (!expId) throw new ProcurementMatchError(422, "NO_EXPENSE_ACCOUNT", "Bill line needs an expense account.");
        bLine.accountId = new mongoose.Types.ObjectId(expId);
        postingLines.push({
          accountId: expId,
          taxable: Number((lineSubMinor / 100).toFixed(2)),
          description: bLine.name || bill.name,
          dims: bLine.dims,
        });
      }
    }

    // Re-aggregate GST per kind so ruleEvaluator emits clean CGST/SGST/IGST lines
    const taxAgg = new Map<string, { kind: "CGST" | "SGST" | "IGST"; itcEligible: boolean; expenseAccountId?: string; amountMinor: number }>();
    for (const te of taxEntries) {
      const k = `${te.kind}:${te.itcEligible}:${te.expenseAccountId ?? ""}`;
      const cur = taxAgg.get(k) ?? { kind: te.kind, itcEligible: te.itcEligible, expenseAccountId: te.expenseAccountId, amountMinor: 0 };
      cur.amountMinor += Math.round(te.amount * 100);
      taxAgg.set(k, cur);
    }

    // Use explicit bill.amountTax if taxes array wasn't itemized on line gstRate
    if (taxEntries.length === 0 && Number(bill.amountTax || 0) > 0) {
      const taxMinor = Math.round(Number(bill.amountTax) * 100);
      totalTaxMinor = taxMinor;
      const itc = bill.gstInputEligible !== false;
      const fallbackExp = blockedAccountFallback(bill, defaultExpAcc);
      if (isIntra) {
        const half = Math.floor(taxMinor / 2);
        taxAgg.set(`CGST:${itc}`, { kind: "CGST", itcEligible: itc, expenseAccountId: fallbackExp, amountMinor: half });
        taxAgg.set(`SGST:${itc}`, { kind: "SGST", itcEligible: itc, expenseAccountId: fallbackExp, amountMinor: taxMinor - half });
      } else {
        taxAgg.set(`IGST:${itc}`, { kind: "IGST", itcEligible: itc, expenseAccountId: fallbackExp, amountMinor: taxMinor });
      }
    }

    const totalMinor = totalTaxableMinor + totalTaxMinor;
    const totalRupees = Number((totalMinor / 100).toFixed(2));
    const tdsAmt = Number(input.tds?.amount ?? (bill.tdsMinor || 0) / 100);
    // CBDT Circular 23/2017: TDS base is the ex-GST taxable value, never the GST-inclusive bill total.
    const tdsPayload =
      tdsAmt > 0
        ? {
            section: input.tds?.section || bill.tdsSection || "194C",
            amount: tdsAmt,
            rate: input.tds?.rate,
            base: Number((totalTaxableMinor / 100).toFixed(2)),
          }
        : undefined;
    const partnerStr = String(bill.vendorId ?? bill.partnerId);

    // Ensure RuleEvaluator receives a valid bill.lines array even if all stock variance happened to cancel (always keep >=1 line)
    if (postingLines.length === 0) {
      throw new ProcurementMatchError(422, "EMPTY_BILL_POSTING", "Bill produced zero posting lines.");
    }

    const postRes = await postEvent(
      { tenantId, actor, session },
      {
        type: "purchase.bill.approved",
        version: 1,
        docId: String(bill._id),
        docNumber: bill.name,
        occurredAt,
        module: "purchase",
        eventId: input.idempotencyKey || `bill-approve:${String(bill._id)}`,
        payload: {
          version: 1,
          docNumber: bill.name,
          partnerId: partnerStr,
          total: totalRupees,
          supplierState: bill.supplierState,
          placeOfSupply: bill.placeOfSupply ?? po?.placeOfSupply,
          lines: postingLines,
          ...(varianceLines.length > 0 ? { variances: varianceLines } : {}),
          ...(taxAgg.size > 0
            ? {
                taxes: [...taxAgg.values()].map((t) => ({
                  kind: t.kind,
                  amount: Number((t.amountMinor / 100).toFixed(2)),
                  itcEligible: t.itcEligible,
                  ...(t.expenseAccountId ? { expenseAccountId: t.expenseAccountId } : {}),
                })),
              }
            : {}),
          ...(tdsPayload ? { tds: tdsPayload } : {}),
        },
      },
    );

    if (postRes.ok === false) {
      throw new ProcurementMatchError(422, postRes.code, `Posting purchase.bill.approved failed: ${postRes.detail}`);
    }

    if (po && match) {
      for (const mLine of match.lines) {
        if (!mLine.poLineId) continue;
        const poLine = po.orderLines.find((ol) => String(ol._id) === mLine.poLineId);
        if (poLine) {
          poLine.billedQty = Number((Number(poLine.billedQty || 0) + mLine.billedQty).toFixed(6));
        }
      }
      const allBilled =
        po.orderLines.length > 0 && po.orderLines.every((ol) => Number(ol.billedQty || 0) >= Number(ol.productQty || 0));
      if (allBilled) po.status = "billed";
      const invSet = new Set((po.invoiceIds ?? []).map(String));
      if (!invSet.has(String(bill._id))) {
        po.invoiceIds = [...(po.invoiceIds ?? []), bill._id as mongoose.Types.ObjectId];
      }
      await po.save({ session: session ?? undefined });
    }

    bill.state = DOCUMENT_STATUS.POSTED;
    bill.amountUntaxed = Number((totalTaxableMinor / 100).toFixed(2));
    bill.amountTax = Number((totalTaxMinor / 100).toFixed(2));
    bill.amountTotal = totalRupees;
    bill.tdsMinor = Math.round(tdsAmt * 100);
    if (tdsPayload?.section) bill.tdsSection = tdsPayload.section;
    bill.amountResidual = Number((totalRupees - tdsAmt).toFixed(2));
    bill.journalEntryId = postRes.entryId;
    if (po) bill.purchaseOrderId = po._id as mongoose.Types.ObjectId;
    bill.poMatchStatus = match ? (input.overrideHold && !match.matched ? "overridden" : "matched") : "pending";
    if (match) bill.poMatchDetails = match as unknown as Record<string, unknown>;
    if (input.overrideReason) bill.discrepancyNotes = input.overrideReason;
    if (mongoose.isValidObjectId(actor.id)) bill.approvedBy = new mongoose.Types.ObjectId(actor.id);
    bill.approvedAt = new Date();
    await bill.save({ session: session ?? undefined });

    return {
      bill,
      journalEntryId: postRes.entryId,
      match,
      poNumber: po?.name,
    };
  });

  return txResult;
}

function blockedAccountFallback(bill: any, defaultExpAcc: any): string | undefined {
  const firstAcc = bill.invoiceLines?.find((l: any) => l?.accountId)?.accountId;
  if (firstAcc) return String(firstAcc);
  return defaultExpAcc?._id ? String(defaultExpAcc._id) : undefined;
}

