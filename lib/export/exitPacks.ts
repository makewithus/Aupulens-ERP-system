/**
 * Exit packs of §65.9 (EXP-02, D30): `tally_pack` (Tally Prime / ERP 9 XML import envelopes) and `quickbooks_pack`
 * (QuickBooks Online and Xero import CSVs). Both are built from the same tenant readers as the accounting pack, so
 * the Tally vouchers re-parsed by the MIG-04 adapter give Aupulens's trial balance to the paisa (AC-EXP-02a).
 * Server only.
 */
import AdmZip from "adm-zip";
import Warehouse from "@/models/inventory/Warehouse";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { TALLY_GROUP_CLASS } from "@/lib/migration/v2/opening";
import { csv, type BuiltPackage } from "./packages";
import { items, journalLines, openItems, parties, rupees2, trialBalance, type TbRow } from "./tenantData";

const day = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** XML text: the five entities escaped and characters XML 1.0 forbids dropped. */
export function xmlText(v: unknown): string {
  return String(v ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
const el = (tag: string, v: unknown) => `<${tag}>${xmlText(v)}</${tag}>`;

/** Predefined Tally group for a class: the §65.4 table read backwards, else by element. */
const ELEMENT_GROUP: Record<string, string> = { ASSET: "Current Assets", LIABILITY: "Current Liabilities", EQUITY: "Reserves & Surplus", INCOME: "Indirect Incomes", EXPENSE: "Indirect Expenses" };
export function tallyParentGroup(classId: string | null): string {
  if (classId) for (const [group, cls] of Object.entries(TALLY_GROUP_CLASS)) if (cls === classId) return group;
  const c = classId ? getAccountClass(classId) : undefined;
  return (c?.element && ELEMENT_GROUP[c.element]) || "Suspense A/c";
}

/** Unique Tally ledger names: the account name, with its code added when two accounts share a name. */
export function tallyLedgerNames(tb: TbRow[]): Map<string, string> {
  const seen = new Map<string, number>();
  for (const a of tb) seen.set(a.name.trim().toLowerCase(), (seen.get(a.name.trim().toLowerCase()) ?? 0) + 1);
  return new Map(tb.map((a) => [a.id, (seen.get(a.name.trim().toLowerCase())! > 1 || !a.name.trim() ? `${a.name.trim()} (${a.code})` : a.name.trim())]));
}

const envelope = (report: string, messages: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE>\n <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n <BODY>\n  <IMPORTDATA>\n   <REQUESTDESC><REPORTNAME>${report}</REPORTNAME></REQUESTDESC>\n   <REQUESTDATA>\n${messages.map((m) => `    <TALLYMESSAGE xmlns:UDF="TallyUDF">${m}</TALLYMESSAGE>`).join("\n")}\n   </REQUESTDATA>\n  </IMPORTDATA>\n </BODY>\n</ENVELOPE>\n`;
const master = (tag: string, name: string, body: string) => `<${tag} NAME="${xmlText(name)}" ACTION="Create">${el("NAME", name)}${body}</${tag}>`;

/**
 * Tally pack: `masters.xml` (one group per Aupulens class under its predefined Tally group, ledgers, stock group,
 * stock items, godowns, units) and `vouchers.xml` (every posted journal as a Journal voucher). Tally signs debits
 * negative: a debit line is ISDEEMEDPOSITIVE Yes with a negative AMOUNT. Import masters first, then vouchers.
 * shortcut: ledgers carry no opening and no bill-wise details (the vouchers hold every balance from the first
 * posting), and stock moves are not inventory vouchers; stock quantities stay in the accounting pack.
 */
export async function buildTallyPack(tenantId: string, now = new Date()): Promise<BuiltPackage> {
  const [tb, itemList, warehouses] = await Promise.all([trialBalance(tenantId), items(tenantId), Warehouse.find({ tenantId }).select("name").lean()]);
  const ledger = tallyLedgerNames(tb);
  const groupOf = (cls: string | null) => (cls ? `Aupulens ${getAccountClass(cls)?.label ?? cls}` : null);
  const masters: string[] = [];
  for (const cls of [...new Set(tb.map((a) => a.accountClass).filter((c): c is string => !!c))].sort()) {
    masters.push(master("GROUP", groupOf(cls)!, `${el("PARENT", tallyParentGroup(cls))}${el("ISADDABLE", "No")}`));
  }
  for (const a of tb) {
    const billWise = a.accountClass === "trade_receivable" || a.accountClass === "trade_payable";
    masters.push(master("LEDGER", ledger.get(a.id)!, `${el("PARENT", groupOf(a.accountClass) ?? tallyParentGroup(null))}${el("ISBILLWISEON", billWise ? "Yes" : "No")}${el("OPENINGBALANCE", "0")}`));
  }
  const units = [...new Set(itemList.map((i) => i.unit || "Nos"))].sort();
  for (const u of units) masters.push(master("UNIT", u, `${el("ISSIMPLEUNIT", "Yes")}${el("DECIMALPLACES", 2)}`));
  if (itemList.length) masters.push(master("STOCKGROUP", "Aupulens items", el("PARENT", "")));
  for (const w of warehouses) masters.push(master("GODOWN", w.name, el("PARENT", "")));
  for (const i of itemList) masters.push(master("STOCKITEM", i.name === i.code ? i.code : `${i.name} (${i.code})`, `${el("PARENT", "Aupulens items")}${el("BASEUNITS", i.unit || "Nos")}${i.hsn ? el("HSNCODE", i.hsn) : ""}`));

  const vouchers: string[] = [];
  let lines = 0;
  for await (const { journal, lines: ls } of journalLines(tenantId)) {
    const entries = ls
      .map((l) => ({ name: ledger.get(l.accountId), net: l.debitMinor - l.creditMinor }))
      .filter((l) => l.name && l.net)
      .map((l) => `<ALLLEDGERENTRIES.LIST>${el("LEDGERNAME", l.name)}${el("ISDEEMEDPOSITIVE", l.net > 0 ? "Yes" : "No")}${el("AMOUNT", rupees2(-l.net))}</ALLLEDGERENTRIES.LIST>`);
    if (!entries.length) continue;
    lines += entries.length;
    const date = (journal.date ?? day(now)).replace(/-/g, "");
    vouchers.push(
      `<VOUCHER VCHTYPE="Journal" ACTION="Create">${el("DATE", date)}${el("GUID", `aupulens-${journal.id}`)}${el("VOUCHERTYPENAME", "Journal")}${el("VOUCHERNUMBER", journal.number)}${el("NARRATION", [journal.ref, journal.origin && `(${journal.origin})`].filter(Boolean).join(" "))}${entries.join("")}</VOUCHER>`,
    );
  }
  const zip = new AdmZip();
  zip.addFile("masters.xml", Buffer.from(envelope("All Masters", masters), "utf8"));
  zip.addFile("vouchers.xml", Buffer.from(envelope("Vouchers", vouchers), "utf8"));
  zip.addFile("README.txt", Buffer.from(`Aupulens Tally pack (${day(now)}).\r\nIn Tally Prime: Import > Masters > masters.xml, then Import > Transactions > vouchers.xml.\r\nAmounts are INR; debits are negative with ISDEEMEDPOSITIVE Yes, as Tally writes them.\r\n`, "utf8"));
  return { fileName: `aupulens-tally-pack-${tenantId}-${day(now)}.zip`, bytes: zip.toBuffer(), counts: { masters: masters.length, vouchers: vouchers.length, voucherLines: lines } };
}

/** QuickBooks Online account type for a class (detail type is left to QuickBooks' default for the type). */
const QBO_TYPE: Record<string, string> = {
  cash: "Bank", bank: "Bank", trade_receivable: "Accounts receivable (A/R)", trade_payable: "Accounts payable (A/P)", inventory: "Other Current Assets",
  ppe: "Fixed Assets", accumulated_depreciation: "Fixed Assets", borrowing: "Long Term Liabilities", revenue: "Income", other_income: "Other Income", material_cost: "Cost of Goods Sold",
};
const QBO_ELEMENT: Record<string, string> = { ASSET: "Other Current Assets", LIABILITY: "Other Current Liabilities", EQUITY: "Equity", INCOME: "Income", EXPENSE: "Expenses" };
export const qboAccountType = (cls: string | null) => (cls && QBO_TYPE[cls]) || QBO_ELEMENT[(cls && getAccountClass(cls)?.element) || ""] || "Other Current Assets";
/** Dates as QuickBooks Online (US) and Xero import them. */
const us = (iso: string | null) => (iso ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}` : "");

/**
 * QuickBooks and Xero pack: chart of accounts, customers, vendors, open invoices and bills, journals (QuickBooks
 * Online journal import) and Xero manual journals, as CSVs in one ZIP. Amounts in rupees with 2 decimals.
 * shortcut: open invoices and bills are single "Opening balance" lines of their amount due; GST is not split.
 */
export async function buildQuickbooksPack(tenantId: string, now = new Date()): Promise<BuiltPackage> {
  const [tb, partyList, open] = await Promise.all([trialBalance(tenantId), parties(tenantId), openItems(tenantId)]);
  const files: Record<string, string> = {};
  const counts: Record<string, number> = {};
  const put = (name: string, header: string[], rows: unknown[][]) => {
    files[name] = csv(header, rows);
    counts[name.replace(/\.csv$/, "")] = rows.length;
  };
  put("chart_of_accounts.csv", ["Account Number", "Account Name", "Account Type", "Detail Type", "Description"], tb.map((a) => [a.code, a.name, qboAccountType(a.accountClass), "", a.accountClass ? `Aupulens class ${a.accountClass}` : ""]));
  for (const kind of ["customer", "vendor"] as const) {
    put(`${kind}s.csv`, [kind === "customer" ? "Customer" : "Vendor", "Company", "Email", "Phone", "Tax Registration (GSTIN)", "PAN", "State"], partyList.filter((p) => p.kind === kind).map((p) => [p.name, p.name, p.email, p.phone, p.gstin, p.pan, p.state]));
  }
  put("open_invoices.csv", ["InvoiceNo", "Customer", "InvoiceDate", "DueDate", "Item(Product/Service)", "ItemDescription", "ItemQuantity", "ItemRate", "ItemAmount"],
    open.filter((o) => o.kind === "invoice").map((o) => [o.number, o.partyName, us(o.date), us(o.dueDate), "Opening balance", `Amount due on ${o.number}`, 1, rupees2(o.residualMinor), rupees2(o.residualMinor)]));
  put("open_bills.csv", ["Bill No", "Vendor", "Bill Date", "Due Date", "Account", "Line Description", "Line Amount"],
    open.filter((o) => o.kind === "bill").map((o) => [o.number, o.partyName, us(o.date), us(o.dueDate), "Opening Balance Equity", `Amount due on ${o.number}`, rupees2(o.residualMinor)]));
  const qbo: unknown[][] = [];
  const xero: unknown[][] = [];
  for await (const { journal, lines } of journalLines(tenantId)) {
    for (const l of lines) {
      const net = l.debitMinor - l.creditMinor;
      if (!net) continue;
      qbo.push([journal.number, us(journal.date), l.accountName, net > 0 ? rupees2(net) : "", net < 0 ? rupees2(-net) : "", l.label || journal.ref, ""]);
      xero.push([journal.ref || journal.number, us(journal.date), l.label || journal.ref, l.accountCode, "No GST", rupees2(net)]);
    }
  }
  put("journals_quickbooks.csv", ["Journal No", "Journal Date", "Account", "Debits", "Credits", "Description", "Name"], qbo);
  put("manual_journals_xero.csv", ["*Narration", "*Date", "Description", "*AccountCode", "*TaxRate", "*Amount"], xero);
  const zip = new AdmZip();
  for (const [name, body] of Object.entries(files)) zip.addFile(name, Buffer.from(body, "utf8"));
  zip.addFile("README.txt", Buffer.from(`Aupulens QuickBooks / Xero pack (${day(now)}). Dates are MM/DD/YYYY; amounts in INR with 2 decimals.\r\nImport the chart of accounts first, then customers and vendors, open invoices and bills, then journals.\r\nXero: amounts are debit positive.\r\n`, "utf8"));
  return { fileName: `aupulens-quickbooks-pack-${tenantId}-${day(now)}.zip`, bytes: zip.toBuffer(), counts };
}
