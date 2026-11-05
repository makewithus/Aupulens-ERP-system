import { currency } from "@/lib/ai/erpQuery";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const figure = (v: number | null, none: string, some: (s: string) => string) => (v === null ? none : some(currency(v)));

/**
 * Plain replies for the summary tools when the Brain is off for a workspace. With it on, the Brain words the same tool
 * results itself. Every figure comes from the tool's row; a null figure means no data and is never shown as zero.
 */
export function summaryReply(tool: string, row: Record<string, any>): string {
  if (tool === "hr_summary") {
    return `HR has ${plural(row.totalEmployees, "employee")} (${row.activeEmployees} active). ${row.onLeaveToday} on leave today.`;
  }
  if (tool === "finance_position") {
    const lines = [
      figure(row.cash, "Cash: no posted cash activity in the ledger, so there is no balance to report.", (s) => `Cash: ${s} (posted ledger).`),
      figure(row.receivables, "Receivables: no issued sales invoices.", (s) => `Customers owe ${s} across ${plural(row.receivableInvoices, "unpaid invoice")}; ${currency(row.overdueReceivables)} of it is overdue (${row.overdueInvoices}).`),
      figure(row.payables, "Payables: no vendor bills on record.", (s) => `Payables: ${s} across ${plural(row.payableBills, "open vendor bill")}.`),
    ];
    if (row.financeInvoiceReceivables !== null) lines.push(`Finance also has ${plural(row.financeInvoices, "open invoice")} for ${currency(row.financeInvoiceReceivables)}, kept as a separate record and not included above.`);
    const posted = [
      [row.ledgerReceivables, row.receivables, "receivables"],
      [row.ledgerPayables, row.payables, "payables"],
    ].filter(([ledger, documents]) => ledger !== documents).map(([ledger, , name]) => `${name} ${ledger === null ? "have no posted entries" : `show ${currency(ledger)}`}`);
    if (posted.length) lines.push(`\nThe ledger differs from these documents: ${posted.join("; ")}.`);
    return lines.join("\n");
  }
  if (tool === "inventory_summary") {
    const lowest = row.lowestProducts.map((p: any) => `- ${p.name}: ${p.onHand}`).join("\n");
    return `${plural(row.productCount, "product")}, total stock value ${currency(row.stockValue)}, ${row.lowStockCount} low on stock (${row.lowStockThreshold} or fewer on hand).${lowest ? `\n\nLowest:\n${lowest}` : ""}`;
  }
  return "";
}
