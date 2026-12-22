/**
 * §61.14 #2: a received purchase order already sits in stock (Dr Inventory, Cr GRNI). Its bill must debit GRNI, or the
 * goods are booked twice: once as expense by the bill and once as cost of goods sold by the delivery.
 * Only what a posted receipt journal really credited to GRNI is cleared, so receipts without a value change nothing.
 * shortcut: a bill posted before its goods arrive clears nothing, and the later receipt leaves its credit in GRNI;
 * handle that order when new companies move to the new engines (COR-20). Same for receipts of the new stock engine.
 */
import type { ClientSession } from "mongoose";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import StockMove from "@/models/inventory/StockMove";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { findRoleAccount } from "@/lib/accounting/accountRoles";

const minor = (n: unknown) => Math.round((Number(n) || 0) * 100);

/** Sets `grniClearedMinor` / `grniClearedQty` on each bill line and returns the GRNI account when anything is cleared. */
export async function allocateGrniToBill(bill: any, tenantId: string, session: ClientSession | null) {
  for (const line of bill.invoiceLines) Object.assign(line, { grniClearedMinor: undefined, grniClearedQty: undefined });
  const poReference = String(bill.poReference ?? "").trim();
  if (!poReference) return null;
  const grni = await findRoleAccount(tenantId, "grni", { session });
  if (!grni) return null;
  // Two bills on one order both write the order, so the second waits and sees what the first cleared.
  await PurchaseOrder.updateOne({ name: poReference, tenantId }, { $set: { updatedAt: new Date() } }, { session });

  const moves = await StockMove.find(
    { tenantId, moveType: "incoming", sourceDocument: poReference, "accounting.journalEntryId": { $ne: null } },
    "lines accounting.journalEntryId",
    { session },
  ).lean<any[]>();
  if (!moves.length) return null;
  const journals = await JournalEntry.find(
    { tenantId, _id: { $in: moves.map((m) => m.accounting.journalEntryId) }, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true } },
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
  for (const move of moves) {
    let left = creditOf.get(String(move.accounting.journalEntryId)) ?? 0;
    const lines = move.lines
      .map((l: any) => ({ productId: l.productId, qty: Number(l.done || l.demand) || 0, value: minor((Number(l.done || l.demand) || 0) * (Number(l.unitCost) || 0)) }))
      .filter((l: any) => l.value > 0);
    let lineTotal = lines.reduce((sum: number, l: any) => sum + l.value, 0);
    for (const line of left > 0 ? lines : []) {
      // The journal's credit, shared by line value; the last line takes the rest.
      const value = line.value === lineTotal ? left : Math.round((left * line.value) / lineTotal);
      add(line.productId, line.qty, value);
      left -= value;
      lineTotal -= line.value;
    }
  }
  const billed = await Invoice.find(
    { tenantId, moveType: "in_invoice", poReference, state: { $in: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED] }, _id: { $ne: bill._id }, "invoiceLines.grniClearedMinor": { $gt: 0 } },
    "invoiceLines.productId invoiceLines.quantity invoiceLines.grniClearedMinor invoiceLines.grniClearedQty",
    { session },
  ).lean<any[]>();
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
