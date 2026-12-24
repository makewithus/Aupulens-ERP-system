/**
 * The journal lines of a vendor bill. Posting a bill and previewing it (SCR-03) both call this, so what a person reviews
 * is what is posted. Fills in the default accounts and the GRNI cleared on `bill`; it never saves the bill.
 */
import type { ClientSession } from "mongoose";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { documentFxRate } from "@/lib/accounting/fxRate";
import { GST_INPUT_ROLES, splitGst } from "@/lib/accounting/gst";
import { allocateGrniToBill } from "@/lib/accounting/grniClearing";
import { validateJournalLinesForPosting } from "@/lib/accounting/journal-validation";

const roundCurrency = (value: number) => Number(value.toFixed(2));

/** `lock: false` is for a preview: it must not write the purchase order. */
export async function billJournalLines(bill: any, tenantId: string, session: ClientSession | null, opts: { lock?: boolean } = {}) {
  if (!bill.invoiceLines?.length) {
    throw new FinancialTransactionError("At least one bill line is required before posting.", 422);
  }

  let payableAccountId = bill.payableAccountId;
  if (!payableAccountId) {
    const defaultPayable = await getRoleAccount(tenantId, "ap_control", { session });
    payableAccountId = defaultPayable._id;
    bill.payableAccountId = defaultPayable._id;
  }

  // §66.4 default_expense: the fallback when a bill line has no account (F4: the tech guide's B3 would block instead).
  for (const line of bill.invoiceLines || []) {
    if (line.accountId) continue;
    line.accountId = (await getRoleAccount(tenantId, "default_expense", { session }))._id as any;
  }

  const fxRate = documentFxRate(bill);

  const subtotal = bill.invoiceLines.reduce(
    (sum: number, line: any) => sum + (Number(line.priceSubtotal) || 0),
    0,
  );
  const rawTotal = roundCurrency(Number(bill.amountTotal) || 0);
  const rawInputTax = bill.gstInputEligible ? roundCurrency(Number(bill.amountTax) || 0) : 0;
  if (rawInputTax < 0 || rawInputTax > rawTotal) throw new FinancialTransactionError("Input GST must be between zero and the bill total.", 422);
  const total = roundCurrency(rawTotal * fxRate);
  const inputTax = roundCurrency(rawInputTax * fxRate);
  const expenseTotal = roundCurrency(total - inputTax);
  const baseUntaxed = roundCurrency((Number(bill.amountUntaxed) || 0) * fxRate);
  const baseTax = roundCurrency((Number(bill.amountTax) || 0) * fxRate);
  const inputLines: any[] = [];
  if (inputTax > 0) {
    const parts = splitGst(inputTax, bill.supplierState, bill.placeOfSupply);
    for (const head of ["cgst", "sgst", "igst"] as const) {
      if (!parts[head]) continue;
      const account = await getRoleAccount(tenantId, GST_INPUT_ROLES[head], { session });
      inputLines.push({ accountId: account._id, debit: parts[head], credit: 0, label: `${head.toUpperCase()} input credit — ${bill.name}`, sourceDocument: bill.name, sourceId: bill._id });
    }
  }
  const grni = await allocateGrniToBill(bill, tenantId, session, opts);
  let allocated = 0;
  const expenseLines = bill.invoiceLines.flatMap((line: any, index: number) => {
    const amount =
      index === bill.invoiceLines.length - 1
        ? roundCurrency(expenseTotal - allocated)
        : roundCurrency(
            subtotal > 0
              ? ((Number(line.priceSubtotal) || 0) / subtotal) * expenseTotal
              : expenseTotal / bill.invoiceLines.length,
          );
    allocated = roundCurrency(allocated + amount);

    // Received goods clear GRNI at the receipt's value; a price difference or tax without credit stays on the line's account.
    const clears = grni ? (line.grniClearedMinor ?? 0) / 100 : 0;
    const rest = roundCurrency(amount - clears);
    const source = { sourceDocument: bill.name, sourceId: bill._id };
    return [
      ...(clears ? [{ accountId: grni!._id, label: `Goods received: ${line.name || bill.name}`, debit: clears, credit: 0, ...source }] : []),
      ...(rest || !clears ? [{ accountId: line.accountId, label: line.name || bill.name, debit: Math.max(rest, 0), credit: Math.max(-rest, 0), ...source }] : []),
    ];
  });

  const lineIds = [
    ...expenseLines,
    ...inputLines,
    {
      accountId: payableAccountId,
      partnerId: bill.partnerId,
      label: `Payable for ${bill.name}`,
      debit: 0,
      credit: total,
      maturityDate: bill.dueDate,
      sourceDocument: bill.name,
      sourceId: bill._id,
    },
  ];

  const validationError = validateJournalLinesForPosting(lineIds);
  if (validationError) {
    throw new FinancialTransactionError(validationError, 422);
  }

  return { lineIds, total, baseUntaxed, baseTax };
}
