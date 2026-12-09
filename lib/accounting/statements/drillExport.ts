/** ACC-14 / COA-07 xlsx exports of the drill levels and the account ledger (D15.2: at most 10,000 lines per file). */
import { DRILL_EXPORT_MAX, DrillError, accountLedger, drillCell, getJournalView } from "./drill";
import { tableToXlsx } from "./xlsx";
import type { ReportColumn } from "@/lib/export/styledWorkbook";

const r = (minor: number | null | undefined) => (minor === null || minor === undefined ? null : minor / 100);
const LINE_COLUMNS: ReportColumn[] = [
  { header: "Date", type: "date" },
  { header: "Journal", type: "text" },
  { header: "Origin", type: "text" },
  { header: "Party", type: "text" },
  { header: "Description", type: "text" },
  { header: "Debit", type: "currency" },
  { header: "Credit", type: "currency" },
];
const lineRow = (l: any) => [l.date, l.journalNumber, l.origin, l.partyName ?? l.partyId, l.label, r(l.debitMinor), r(l.creditMinor)];

export async function exportDrillLevel(tenantId: string, q: URLSearchParams): Promise<{ file: Uint8Array; filename: string }> {
  const level = q.get("level") || "accounts";
  if (level === "journal") {
    const j = await getJournalView(tenantId, q.get("journalId") ?? "");
    const file = await tableToXlsx({
      title: `Journal ${j.journalNumber}`,
      stamp: `${j.date} · ${j.status} · origin ${j.origin ?? "manual"} · ${j.balanced ? "balanced" : "NOT BALANCED"}`,
      columns: [{ header: "Line", type: "integer" }, { header: "Account code", type: "text" }, { header: "Account", type: "text" }, { header: "Description", type: "text" }, { header: "Debit", type: "currency" }, { header: "Credit", type: "currency" }],
      rows: j.lines.map((l: any) => [l.lineIndex + 1, l.accountCode, l.accountName, l.label, r(l.debitMinor), r(l.creditMinor)]),
      totals: { 4: "sum", 5: "sum" },
    });
    return { file, filename: `journal_${j.journalNumber.replace(/[^\w-]+/g, "_") || j.journalId}.xlsx` };
  }
  const cellKey = q.get("cellKey") ?? "";
  if (level === "accounts") {
    const d: any = await drillCell(tenantId, cellKey, undefined, { level: "accounts" });
    const file = await tableToXlsx({
      title: `${d.rowLabel ?? d.rowId} · accounts`,
      stamp: `${d.column.from} to ${d.column.to} · cell ${r(d.cellAmountMinor)} · ledger revision ${d.stamp.ledgerRevision} · mapping ${d.stamp.mappingVersion}`,
      columns: [{ header: "Account code", type: "text" }, { header: "Account", type: "text" }, { header: "Class", type: "text" }, { header: "Amount", type: "currency" }],
      rows: d.groups.map((g: any) => [g.accountCode, g.accountName, g.classId, r(g.amountMinor)]),
      totals: { 3: "sum" },
    });
    return { file, filename: `drill_${d.rowId}_accounts.xlsx` };
  }
  if (level === "lines") {
    const d: any = await drillCell(tenantId, cellKey, undefined, { level: "lines", accountId: q.get("accountId") ?? undefined, exportRows: DRILL_EXPORT_MAX });
    const file = await tableToXlsx({
      title: `${d.account.accountCode ?? ""} ${d.account.accountName} · ${d.rowLabel ?? d.rowId}`.trim(),
      stamp: `${d.column.from} to ${d.column.to} · ${d.basis} · opening ${r(d.openingMinor)} · closing ${r(d.closingMinor)} · ledger revision ${d.stamp.ledgerRevision}`,
      columns: LINE_COLUMNS,
      rows: d.lines.map(lineRow),
      totals: { 5: "sum", 6: "sum" },
      truncated: Boolean(d.nextCursor),
    });
    return { file, filename: `drill_${d.account.accountCode ?? d.account.accountId}_lines.xlsx` };
  }
  throw new DrillError(400, "INVALID_LEVEL", "level must be accounts, lines or journal.");
}

export async function exportAccountLedger(tenantId: string, accountId: string, from: string, to: string) {
  const d = await accountLedger(tenantId, accountId, { from, to, exportRows: DRILL_EXPORT_MAX });
  const file = await tableToXlsx({
    title: `${d.account.accountCode ?? ""} ${d.account.accountName} · ledger`.trim(),
    stamp: `${from} to ${to} · opening ${r(d.openingMinor)} · closing ${r(d.closingMinor)} · source ${d.source}`,
    columns: [...LINE_COLUMNS, { header: "Balance", type: "currency" }],
    rows: d.lines.map((l) => [...lineRow(l), r(l.balanceMinor)]),
    totals: { 5: "sum", 6: "sum" },
    truncated: Boolean(d.nextCursor),
  });
  return { file, filename: `ledger_${d.account.accountCode ?? accountId}_${from}_${to}.xlsx` };
}
