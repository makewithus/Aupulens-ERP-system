/**
 * §61.14 #2: a received purchase order already sits in stock (Dr Inventory, Cr GRNI). Its bill must debit GRNI, or the
 * goods are booked twice: once as expense by the bill and once as cost of goods sold by the delivery.
 * Only what a posted receipt journal really credited to GRNI is cleared, so receipts without a value change nothing.
 * Reads both legacy `StockMove` receipts and kernel `InventoryTransfer` / `StockLedgerMove` receipts.
 * `clearPreBilledPoOnReceipt` handles the reverse order (bill posted before goods arrive) with a purchase reclassification.
 */
import type { ClientSession } from "mongoose";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import StockMove from "@/models/inventory/StockMove";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { findRoleAccount, getRoleAccount } from "@/lib/accounting/accountRoles";
import { documentFxRate } from "@/lib/accounting/fxRate";
import { createPostedJournalEntry, reverseJournal, type PostingTx } from "@/lib/accounting/posting";

const minor = (n: unknown) => Math.round((Number(n) || 0) * 100);

const GRNI_CLEAR_PREFIX = "GRNI-CLEAR/";

/**
 * The bills whose own journal still stands. A bill stays "posted" after its journal is reversed, so its state is not
 * enough. Older AP-agent bills carry no journal id: those are matched by bill number and vendor.
 */
async function billsWithLiveJournal<B extends { name: string; partnerId: unknown }>(tenantId: string, bills: B[], session: ClientSession | null): Promise<B[]> {
  if (!bills.length) return bills;
  const journalOf = (b: any) => b.journalId ?? b.journalEntryId;
  const reversed = await JournalEntry.find(
    {
      tenantId,
      isReversed: true,
      $or: [{ _id: { $in: bills.map(journalOf).filter(Boolean) } }, { origin: "purchase", "header.ref": { $in: bills.filter((b) => !journalOf(b)).map((b) => b.name) } }],
    },
    "header.ref lineIds.partnerId",
    { session },
  ).lean<any[]>();
  return bills.filter((b) => !reversed.some((j) => journalOf(b)
    ? String(j._id) === String(journalOf(b))
    : j.header?.ref === b.name && j.lineIds.some((l: any) => String(l.partnerId) === String(b.partnerId))));
}

/**
 * Called by `reverseJournal`: a reversed vendor bill no longer covers the goods it was cleared against, so its
 * `GRNI-CLEAR` journals are reversed too and the receipt is open for the corrected bill.
 */
export async function reverseGrniClearsOfBill(
  tenantId: string,
  billJournal: { _id: unknown; header?: { ref?: string }; lineIds?: any[] },
  opts: { date: Date; ref: string; createdBy?: string },
  tx: PostingTx | null,
) {
  const session = tx?.session ?? null;
  const partnerIds = (billJournal.lineIds ?? []).map((l) => l.partnerId).filter(Boolean);
  const bills = await Invoice.find(
    {
      tenantId,
      moveType: "in_invoice",
      $or: [
        { journalId: billJournal._id },
        { journalEntryId: billJournal._id },
        { journalId: null, journalEntryId: null, name: billJournal.header?.ref, partnerId: { $in: partnerIds } },
      ],
    },
    "poReference purchaseOrderId",
    { session },
  ).lean<any[]>();
  for (const bill of bills) {
    // Same lock as the receipt takes, so a receipt being validated now either sees this reversal or waits for it.
    if (bill.poReference || bill.purchaseOrderId) {
      await PurchaseOrder.updateOne(
        { tenantId, ...(bill.poReference ? { name: bill.poReference } : { _id: bill.purchaseOrderId }) },
        { $set: { updatedAt: new Date() } },
        { session },
      );
    }
    const clears = await JournalEntry.find(
      {
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        isReversed: { $ne: true },
        reversedEntryId: null,
        "header.ref": { $regex: `^${GRNI_CLEAR_PREFIX}` },
        "lineIds.sourceId": bill._id,
      },
      "_id",
      { session },
    ).lean<any[]>();
    for (const clear of clears) await reverseJournal(tenantId, clear._id, opts, tx);
  }
}

/** Sets `grniClearedMinor` / `grniClearedQty` on each bill line and returns the GRNI account when anything is cleared. */
export async function allocateGrniToBill(
  bill: any,
  tenantId: string,
  session: ClientSession | null,
  opts: { lock?: boolean; poId?: unknown } = {},
) {
  for (const line of bill.invoiceLines) Object.assign(line, { grniClearedMinor: undefined, grniClearedQty: undefined });
  const poReference = String(bill.poReference ?? "").trim();
  if (!poReference) return null;
  const grni = await findRoleAccount(tenantId, "grni", { session });
  if (!grni) return null;
  // Two bills on one order both write the order, so the second waits and sees what the first cleared.
  if (opts.lock !== false) {
    await PurchaseOrder.updateOne({ name: poReference, tenantId }, { $set: { updatedAt: new Date() } }, { session });
  }

  const poId = opts.poId ?? bill.purchaseOrderId ?? null;
  const kernelFilter: Record<string, unknown> = {
    tenantId,
    operation: "receipt",
    state: "done",
    journalEntryId: { $ne: null },
    $or: [{ "source.number": poReference }, ...(poId ? [{ "source.id": poId }] : [])],
  };

  const [moves, kernelTransfers] = await Promise.all([
    StockMove.find(
      { tenantId, moveType: "incoming", sourceDocument: poReference, "accounting.journalEntryId": { $ne: null } },
      "lines accounting.journalEntryId",
      { session },
    ).lean<any[]>(),
    InventoryTransfer.find(kernelFilter, "_id journalEntryId", { session }).lean<any[]>(),
  ]);
  if (!moves.length && !kernelTransfers.length) return null;

  const kernelMoves = kernelTransfers.length
    ? await StockLedgerMove.find(
        { tenantId, transferId: { $in: kernelTransfers.map((t) => t._id) } },
        "transferId itemId qty valueMinor journalEntryId",
        { session },
      ).lean<any[]>()
    : [];

  const journalIds = [
    ...moves.map((m) => m.accounting.journalEntryId),
    ...kernelTransfers.map((t) => t.journalEntryId),
  ];
  const journals = await JournalEntry.find(
    { tenantId, _id: { $in: journalIds }, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true } },
    "lineIds.accountId lineIds.credit",
    { session },
  ).lean<any[]>();
  const creditOf = new Map(journals.map((j) => [
    String(j._id),
    j.lineIds.filter((l: any) => String(l.accountId) === String(grni._id)).reduce((sum: number, l: any) => sum + minor(l.credit), 0),
  ]));

  // Per product: quantity and paise received and not yet billed.
  const open = new Map<string, { qty: number; value: number }>();
  const add = (productId: unknown, qty: number, value: number) => {
    const row = open.get(String(productId)) ?? { qty: 0, value: 0 };
    open.set(String(productId), { qty: row.qty + qty, value: row.value + value });
  };
  const pushAllocated = (jeId: unknown, lines: Array<{ productId: unknown; qty: number; value: number }>) => {
    let left = creditOf.get(String(jeId)) ?? 0;
    let lineTotal = lines.reduce((sum, l) => sum + l.value, 0);
    for (const line of left > 0 ? lines : []) {
      // The journal's credit, shared by line value; the last line takes the rest.
      const value = line.value === lineTotal ? left : Math.round((left * line.value) / lineTotal);
      add(line.productId, line.qty, value);
      left -= value;
      lineTotal -= line.value;
    }
  };
  for (const move of moves) {
    const lines = move.lines
      .map((l: any) => ({ productId: l.productId, qty: Number(l.done || l.demand) || 0, value: minor((Number(l.done || l.demand) || 0) * (Number(l.unitCost) || 0)) }))
      .filter((l: any) => l.value > 0);
    pushAllocated(move.accounting.journalEntryId, lines);
  }
  for (const tr of kernelTransfers) {
    const lines = kernelMoves
      .filter((m) => String(m.transferId) === String(tr._id))
      .map((m) => ({ productId: m.itemId, qty: Number(m.qty) || 0, value: Math.round(Number(m.valueMinor) || 0) }))
      .filter((l) => l.value > 0);
    pushAllocated(tr.journalEntryId, lines);
  }
  const billedFilter: Record<string, unknown> = {
    tenantId,
    moveType: "in_invoice",
    poReference,
    state: { $in: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED] },
    "invoiceLines.grniClearedMinor": { $gt: 0 },
  };
  if (bill._id) billedFilter._id = { $ne: bill._id };
  const billed = await billsWithLiveJournal(tenantId, await Invoice.find(
    billedFilter,
    "name partnerId journalId journalEntryId invoiceLines.productId invoiceLines.quantity invoiceLines.grniClearedMinor invoiceLines.grniClearedQty",
    { session },
  ).lean<any[]>(), session);
  for (const line of billed.flatMap((b) => b.invoiceLines)) {
    if (line.grniClearedMinor > 0) add(line.productId, -(line.grniClearedQty ?? line.quantity), -line.grniClearedMinor);
  }

  let cleared = false;
  for (const line of bill.invoiceLines) {
    const row = line.productId && open.get(String(line.productId));
    const qty = row ? Math.min(Number(line.quantity) || 0, row.qty) : 0;
    if (!row || qty <= 0 || row.value <= 0) continue;
    const value = qty === row.qty ? row.value : Math.round((row.value * qty) / row.qty);
    Object.assign(line, { grniClearedMinor: value, grniClearedQty: qty });
    row.qty -= qty;
    row.value -= value;
    cleared = true;
  }
  return cleared ? grni : null;
}

/**
 * §61.14 Batch 3B: when goods arrive AFTER a vendor bill for the same PO already posted Dr Expense / Cr AP,
 * clear the receipt's GRNI credit against that bill's expense account (origin "purchase") and stamp
 * `grniClearedMinor`/`grniClearedQty` on the bill line so neither bill nor receipt double-counts cost.
 * Posts one journal per bill, so reversing a bill reverses only its own clearing (`reverseGrniClearsOfBill`).
 */
export async function clearPreBilledPoOnReceipt(input: {
  tenantId: string;
  poReference?: string;
  poId?: unknown;
  receiptJournalEntryId: unknown;
  receivedLines: Array<{ productId: unknown; qty: number; valueMinor: number }>;
  occurredAt: Date;
  createdBy?: string;
  tx: PostingTx | null;
}): Promise<{ clearedMinor: number; journalEntryIds?: unknown[] }> {
  const poReference = String(input.poReference ?? "").trim();
  if (!poReference && !input.poId) return { clearedMinor: 0 };
  const session = input.tx?.session ?? null;
  const grni = await findRoleAccount(input.tenantId, "grni", { session });
  if (!grni) return { clearedMinor: 0 };

  const receiptJe = await JournalEntry.findOne(
    { _id: input.receiptJournalEntryId, tenantId: input.tenantId, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true } },
    "lineIds.accountId lineIds.credit",
    { session },
  ).lean<any>();
  let grniLeftMinor = (receiptJe?.lineIds ?? [])
    .filter((l: any) => String(l.accountId) === String(grni._id))
    .reduce((sum: number, l: any) => sum + minor(l.credit), 0);
  if (grniLeftMinor <= 0) return { clearedMinor: 0 };

  // Serialize concurrent receipt validation and bill posting on the same PO.
  if (poReference) {
    await PurchaseOrder.updateOne({ name: poReference, tenantId: input.tenantId }, { $set: { updatedAt: new Date() } }, { session });
  } else if (input.poId) {
    await PurchaseOrder.updateOne({ _id: input.poId, tenantId: input.tenantId }, { $set: { updatedAt: new Date() } }, { session });
  }

  const poOr: Array<Record<string, unknown>> = [];
  if (poReference) poOr.push({ poReference });
  if (input.poId) poOr.push({ purchaseOrderId: input.poId });
  const bills = await billsWithLiveJournal(input.tenantId, await Invoice.find({
    tenantId: input.tenantId,
    moveType: "in_invoice",
    state: { $in: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED] },
    $or: poOr,
  })
    .sort({ invoiceDate: 1, _id: 1 })
    .session(session), session);
  if (!bills.length) return { clearedMinor: 0 };

  const openByProduct = new Map<string, { qty: number; valueMinor: number }>();
  for (const l of input.receivedLines) {
    const k = String(l.productId ?? "");
    if (!k || !(l.qty > 0) || !(l.valueMinor > 0)) continue;
    const cur = openByProduct.get(k) ?? { qty: 0, valueMinor: 0 };
    openByProduct.set(k, { qty: cur.qty + l.qty, valueMinor: cur.valueMinor + Math.round(l.valueMinor) });
  }
  if (!openByProduct.size) return { clearedMinor: 0 };

  let defaultExpenseId: unknown;
  let totalClearedMinor = 0;
  const journalEntryIds: unknown[] = [];
  const ref = `${GRNI_CLEAR_PREFIX}${poReference || String(input.poId)}`;

  for (const bill of bills) {
    if (grniLeftMinor <= 0) break;
    let fxRate = 1;
    try {
      fxRate = documentFxRate(bill);
    } catch {
      continue;
    }
    const subtotal = (bill.invoiceLines ?? []).reduce((s: number, l: any) => s + (Number(l.priceSubtotal) || 0), 0);
    const rawTotal = Number(bill.amountTotal) || 0;
    const rawInputTax = bill.gstInputEligible ? Number(bill.amountTax) || 0 : 0;
    const expenseTotalMinor = Math.round(Math.max(0, rawTotal - rawInputTax) * fxRate * 100);
    let allocated = 0;
    let billClearedMinor = 0;
    const creditLines: Array<{ accountId: unknown; debit: number; credit: number; label: string; sourceDocument: string; sourceId: unknown }> = [];

    for (let i = 0; i < (bill.invoiceLines ?? []).length; i++) {
      const line: any = bill.invoiceLines[i];
      const lineNetMinor =
        i === bill.invoiceLines.length - 1
          ? Math.max(0, expenseTotalMinor - allocated)
          : Math.round(subtotal > 0 ? ((Number(line.priceSubtotal) || 0) / subtotal) * expenseTotalMinor : expenseTotalMinor / bill.invoiceLines.length);
      allocated += lineNetMinor;

      const prodKey = line.productId ? String(line.productId) : "";
      const rec = prodKey ? openByProduct.get(prodKey) : undefined;
      if (!rec || rec.qty <= 0 || rec.valueMinor <= 0 || grniLeftMinor <= 0) continue;

      const prevMinor = Math.round(Number(line.grniClearedMinor) || 0);
      // Unset on bills from the v2 purchase flow: the whole line was cleared.
      const prevQty = Number(line.grniClearedQty ?? (prevMinor > 0 ? line.quantity : 0)) || 0;
      const remQty = (Number(line.quantity) || 0) - prevQty;
      const remBillMinor = lineNetMinor - prevMinor;
      if (remQty <= 0 || remBillMinor <= 0) continue;

      const qtyToClear = Math.min(rec.qty, remQty);
      const recValForQty = qtyToClear === rec.qty ? rec.valueMinor : Math.round((rec.valueMinor * qtyToClear) / rec.qty);
      const clearMinor = Math.min(recValForQty, remBillMinor, grniLeftMinor);
      if (clearMinor <= 0) continue;

      let creditAcctId = line.accountId;
      if (!creditAcctId) {
        if (!defaultExpenseId) defaultExpenseId = (await getRoleAccount(input.tenantId, "default_expense", { session }))._id;
        creditAcctId = defaultExpenseId;
      }

      line.grniClearedMinor = prevMinor + clearMinor;
      line.grniClearedQty = prevQty + qtyToClear;
      rec.qty -= qtyToClear;
      rec.valueMinor -= recValForQty;
      grniLeftMinor -= clearMinor;
      billClearedMinor += clearMinor;

      creditLines.push({
        accountId: creditAcctId,
        debit: 0,
        credit: clearMinor / 100,
        label: `Pre-billed PO receipt clear: ${line.name || bill.name}`,
        sourceDocument: bill.name,
        sourceId: bill._id,
      });
    }

    if (!creditLines.length) continue;
    bill.markModified("invoiceLines");
    await bill.save({ session: session ?? undefined });
    totalClearedMinor += billClearedMinor;
    const amount = billClearedMinor / 100;
    const je = await createPostedJournalEntry(
      {
        tenantId: input.tenantId,
        origin: "purchase",
        voucherType: VOUCHER_TYPE.PURCHASE,
        header: { date: input.occurredAt, journalType: "purchase", ref },
        lineIds: [
          {
            accountId: grni._id,
            debit: amount,
            credit: 0,
            label: `GRNI cleared by pre-billed PO ${poReference || String(input.poId)}`,
            sourceDocument: bill.name,
            sourceId: bill._id,
          },
          ...creditLines,
        ],
        totals: { amountUntaxed: amount, amountTax: 0, amountTotal: amount },
        createdBy: input.createdBy,
      },
      input.tx,
    );
    journalEntryIds.push(je._id);
  }

  return { clearedMinor: totalClearedMinor, journalEntryIds };
}
