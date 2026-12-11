import type mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";
import { createPostedJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { getRoleAccounts, type AccountRoleId } from "@/lib/accounting/accountRoles";

/** D-10 (owner-approved 2026-11-09): the lock category of a stock move's journal follows its journal type. */
export function stockMoveLockModule(moveType: string | undefined): "sales" | "purchases" | "accountant" {
  if (moveType === "outgoing") return "sales";
  if (moveType === "adjustment") return "accountant";
  return "purchases"; // incoming receipts (journal type "purchase")
}

type StockMoveAccountingResult = {
  journalEntryId?: mongoose.Types.ObjectId;
  debitAccount?: string;
  creditAccount?: string;
  totalValue: number;
};

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

function adjustmentQuantity(move: any) {
  return (move.lines || []).reduce((sum: number, line: any) => sum + (Number(line.done || line.demand) || 0), 0);
}

function getMoveValue(move: any) {
  return roundCurrency(
    (move.lines || []).reduce((sum: number, line: any) => {
      const qty = Number(line.done || line.demand) || 0;
      const unitCost = Number(line.unitCost) || 0;
      return sum + qty * unitCost;
    }, 0),
  );
}

export async function postStockMoveAccounting({
  move,
  tenantId,
  createdBy,
  tx = null,
}: {
  move: any;
  tenantId: string;
  createdBy: string;
  /** EVT-04: when given, the journal joins the stock move's transaction. */
  tx?: PostingTx | null;
}): Promise<StockMoveAccountingResult> {
  if (move.accounting?.journalEntryId) {
    return {
      journalEntryId: move.accounting.journalEntryId,
      debitAccount: move.accounting.debitAccount,
      creditAccount: move.accounting.creditAccount,
      totalValue: Number(move.valuation?.totalValue) || getMoveValue(move),
    };
  }

  const existingEntry = await JournalEntry.findOne({
    tenantId,
    "header.ref": move.reference,
    voucherType: VOUCHER_TYPE.JOURNAL,
  }).session(tx?.session ?? null);
  if (existingEntry) {
    return {
      journalEntryId: existingEntry._id as mongoose.Types.ObjectId,
      debitAccount: move.accounting?.debitAccount,
      creditAccount: move.accounting?.creditAccount,
      totalValue: Number(existingEntry.totals?.amountTotal) || 0,
    };
  }

  const totalValue = roundCurrency(Number(move.valuation?.totalValue) || getMoveValue(move));
  if (totalValue <= 0) {
    throw new Error("Stock move valuation must be greater than zero before accounting can be created.");
  }

  if (move.moveType === "internal") {
    const inventoryAccount = (await getRoleAccounts(tenantId, ["inventory"], { session: tx?.session })).inventory;
    return { totalValue, debitAccount: inventoryAccount.name, creditAccount: inventoryAccount.name };
  }

  // C-20 / D-10 (owner, 2026-11-09): receipts follow the Purchases lock, deliveries Sales, adjustments Accountant, checked
  // on the date this journal gets (the move's effective date), before any role lookup or write.
  await assertTransactionNotLocked(tenantId, stockMoveLockModule(move.moveType), move.effectiveDate || new Date());

  // ACC-08: only the roles this move posts to. A count gain credits inventory_change (F11, owner 2026-12-06), not equity.
  const gain = move.moveType === "adjustment" && adjustmentQuantity(move) >= 0;
  const roles: AccountRoleId[] = ["inventory"];
  if (!["outgoing", "adjustment"].includes(move.moveType)) roles.push("grni"); // receipts
  if (move.moveType === "outgoing" || (move.moveType === "adjustment" && !gain)) roles.push("cogs");
  if (gain) roles.push("inventory_change");
  const accounts = await getRoleAccounts(tenantId, roles, { session: tx?.session });
  const inventoryAccount = accounts.inventory;

  let debitAccount = inventoryAccount;
  let creditAccount = accounts.grni;
  let journalType: "purchase" | "sale" | "general" = "purchase";

  if (move.moveType === "outgoing") {
    debitAccount = accounts.cogs;
    creditAccount = inventoryAccount;
    journalType = "sale";
  }

  if (move.moveType === "adjustment") {
    if (!gain) {
      debitAccount = accounts.cogs;
      creditAccount = inventoryAccount;
    } else {
      debitAccount = inventoryAccount;
      creditAccount = accounts.inventory_change;
    }
    journalType = "general";
  }

  const lineIds = [
    {
      accountId: debitAccount._id,
      label: `Inventory move ${move.reference}`,
      debit: totalValue,
      credit: 0,
      sourceDocument: move.reference,
      sourceId: move._id,
    },
    {
      accountId: creditAccount._id,
      label: `Inventory move ${move.reference}`,
      debit: 0,
      credit: totalValue,
      sourceDocument: move.reference,
      sourceId: move._id,
    },
  ];

  const journalEntry = await createPostedJournalEntry({
    tenantId,
    origin: "inventory",
    header: {
      name: `STK/${move.reference}`,
      date: move.effectiveDate || new Date(),
      ref: move.reference,
      journalType,
    },
    voucherType: VOUCHER_TYPE.JOURNAL,
    lineIds,
    totals: {
      amountUntaxed: totalValue,
      amountTax: 0,
      amountTotal: totalValue,
    },
    createdBy,
  }, tx);

  return {
    journalEntryId: journalEntry._id as mongoose.Types.ObjectId,
    debitAccount: debitAccount.name,
    creditAccount: creditAccount.name,
    totalValue,
  };
}
