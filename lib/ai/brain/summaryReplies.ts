import { currency } from "@/lib/ai/erpQuery";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const figure = (v: number | null, none: string, some: (s: string) => string) => (v === null ? none : some(currency(v)));

/** Tools with a plain reply here: the planner's fallback and the Brain-off paths can word only these. */
export const SUMMARY_REPLY_TOOLS = new Set(["hr_summary", "pipeline_summary", "purchase_order_summary", "finance_position", "inventory_summary"]);

/**
 * Plain replies for the summary tools when the Brain is off for a workspace. With it on, the Brain words the same tool
 * results itself. Every figure comes from the tool's row; a null figure means no data and is never shown as zero.
 */
export function summaryReply(tool: string, row: Record<string, any>): string {
  if (tool === "hr_summary") {
    return `HR has ${plural(row.totalEmployees, "employee")} (${row.activeEmployees} active). ${row.onLeaveToday} on leave today.`;
  }
  if (tool === "pipeline_summary") {
    const stages = row.stages.map((s: any) => `- ${s.stage}: ${s.count}, ${currency(s.value)}`).join("\n");
    const open = `${row.openCount} open ${row.openCount === 1 ? "opportunity" : "opportunities"}, pipeline value ${currency(row.openValue)}.`;
    return `${open}${stages ? `\n\n${stages}` : ""}\n\nExcludes ${row.closedWonCount} Closed Won and ${row.closedLostCount} Closed Lost.`;
  }
  if (tool === "purchase_order_summary") {
    if (!row.totalCount) return "No purchase orders are recorded in this workspace yet.";
    const statuses = row.statuses.map((s: any) => `- ${s.status.replace(/_/g, " ")}: ${s.count}, ${currency(s.value)}`).join("\n");
    const vendors = row.vendors.map((v: any) => `- ${v.vendor}: ${v.count}, ${currency(v.value)}`).join("\n");
    const unlinked = row.unlinkedCount ? `\n\n${plural(row.unlinkedCount, "purchase order")} (${currency(row.unlinkedValue)}) ${row.unlinkedCount === 1 ? "has" : "have"} no linked vendor.` : "";
    return `${plural(row.totalCount, "purchase order")}, total ${currency(row.totalValue)}.\n\n${statuses}\n\nNo orders in any other status.${vendors ? `\n\nBy vendor:\n${vendors}` : ""}${unlinked}`;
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
    if (!row.productCount) {
      const figures = `Stock value: ${currency(row.stockValue)}\nLow-stock products: ${row.lowStockCount}`;
      if (!row.inventoryItemCount) return `Products: 0\n${figures}\nStock health: can't be assessed, because no inventory products are recorded.`;
      return `Products: 0\nInventory items: ${row.inventoryItemCount}\n${figures}\nStock health: can't be assessed, because no product records exist. Inventory items are kept as a separate list and aren't included in the stock value or low-stock figures.`;
    }
    const lowest = row.lowestProducts.map((p: any) => `- ${p.name}: ${p.onHand}`).join("\n");
    return `${plural(row.productCount, "product")}, total stock value ${currency(row.stockValue)}, ${row.lowStockCount} low on stock (${row.lowStockThreshold} or fewer on hand).${lowest ? `\n\nLowest:\n${lowest}` : ""}`;
  }
  return "";
}
