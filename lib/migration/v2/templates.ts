/**
 * Excel and CSV templates (§65.4, MIG-06, D26). One template per entity type: the columns, which are required and
 * how each value is read. A file's header row is mapped to template keys by header text, never by position, so
 * columns may come in any order (AC-MIG-06a). A saved column map (`migration_maps` kind `column`) names the
 * headers a customer's own files use; without one, a header that equals a key, label or alias maps by itself.
 * Money becomes debit-positive paise through `parseMoney`, dates `YYYY-MM-DD` through `parseDate` with the
 * file's declared format. Pure: no models (the map lookup lives in staging.ts).
 */
import ExcelJS from "exceljs";
import { parseMoney } from "@/lib/parse/money";
import { parseDate, type DateFormat } from "@/lib/parse/date";
import type { StagingIssue } from "@/models/admin/MigrationV2";

export type ColumnType = "text" | "money" | "date" | "number" | "bool" | "currency" | "enum";

export interface TemplateColumn {
  key: string;
  label: string;
  type: ColumnType;
  required?: boolean;
  aliases?: string[];
  values?: string[];
  help?: string;
}

const col = (key: string, label: string, type: ColumnType, extra: Partial<TemplateColumn> = {}): TemplateColumn => ({ key, label, type, ...extra });
const history = col("history", "History", "bool", { help: "Yes for prior-period rows loaded for comparatives only (may fall in a locked period)." });

export const TEMPLATES: Record<string, { label: string; identity: string[]; columns: TemplateColumn[] }> = {
  account: {
    label: "Chart of accounts and opening trial balance",
    identity: ["code"],
    columns: [
      col("code", "Account code", "text", { required: true, aliases: ["code", "ledger code"] }),
      col("name", "Account name", "text", { required: true, aliases: ["ledger", "ledger name", "account"] }),
      col("group", "Group", "text", { aliases: ["parent", "under"] }),
      col("class", "Account class", "text", { help: "Aupulens account class id, e.g. inventory, trade_receivable." }),
      col("openingMinor", "Opening balance", "money", { aliases: ["opening", "balance"], help: "Debit positive; Dr/Cr suffix or brackets allowed." }),
      col("currency", "Currency", "currency"),
      col("description", "Description", "text"),
    ],
  },
  party: {
    label: "Customers and vendors",
    identity: ["kind", "code"],
    columns: [
      col("kind", "Kind", "enum", { required: true, values: ["customer", "vendor"], aliases: ["type"] }),
      col("code", "Party code", "text", { required: true, aliases: ["code"] }),
      col("name", "Party name", "text", { required: true, aliases: ["name", "display name", "customer name", "vendor name"] }),
      col("gstin", "GSTIN", "text", { aliases: ["gst number", "gst no"] }),
      col("pan", "PAN", "text"),
      col("state", "State", "text", { aliases: ["billing state"] }),
      col("openingMinor", "Opening balance", "money", { aliases: ["opening", "balance"], help: "Debit positive (receivable); credit for payables." }),
      // MIG-13: the contact columns the Sales and CRM imports carried, so every path gives the same party record.
      col("companyName", "Company name", "text", { aliases: ["company"] }),
      col("email", "Email", "text"),
      col("phone", "Phone", "text"),
      col("mobile", "Mobile", "text"),
      col("street", "Billing street", "text", { aliases: ["street", "address"] }),
      col("city", "Billing city", "text", { aliases: ["city"] }),
      col("zip", "Billing zip", "text", { aliases: ["zip", "pin code", "pincode"] }),
    ],
  },
  item: {
    label: "Items",
    identity: ["code"],
    columns: [
      col("code", "Item code", "text", { required: true, aliases: ["sku", "code"] }),
      col("name", "Item name", "text", { required: true, aliases: ["name"] }),
      col("unit", "Unit", "text", { aliases: ["uom"] }),
      col("hsn", "HSN/SAC", "text", { aliases: ["hsn", "sac"] }),
      col("gstRate", "GST rate %", "number", { aliases: ["gst rate", "tax rate"] }),
    ],
  },
  open_item: {
    label: "Open invoices and bills",
    identity: ["kind", "party", "number"],
    columns: [
      col("kind", "Kind", "enum", { required: true, values: ["invoice", "bill"], aliases: ["type"] }),
      col("number", "Document number", "text", { required: true, aliases: ["invoice number", "bill number", "number"] }),
      col("party", "Party code", "text", { required: true, aliases: ["party", "customer", "vendor"] }),
      col("date", "Document date", "date", { required: true, aliases: ["date", "invoice date", "bill date"] }),
      col("dueDate", "Due date", "date", { aliases: ["due"] }),
      col("taxableMinor", "Taxable value", "money", { aliases: ["taxable", "base"] }),
      col("taxRate", "Tax rate %", "number", { aliases: ["gst rate", "rate"] }),
      col("taxMinor", "Tax amount", "money", { aliases: ["tax", "gst"] }),
      col("totalMinor", "Total", "money", { required: true, aliases: ["total", "amount"] }),
      col("residualMinor", "Amount due", "money", { required: true, aliases: ["due amount", "balance", "outstanding", "residual"] }),
      col("currency", "Currency", "currency"),
      history,
    ],
  },
  stock: {
    label: "Stock on hand",
    identity: ["item", "warehouse", "batch"],
    columns: [
      col("item", "Item code", "text", { required: true, aliases: ["item", "sku"] }),
      col("warehouse", "Warehouse", "text", { required: true, aliases: ["godown", "location"] }),
      col("batch", "Batch", "text"),
      col("qty", "Quantity", "number", { required: true, aliases: ["qty"] }),
      col("valueMinor", "Value", "money", { required: true, aliases: ["value", "amount"] }),
    ],
  },
  asset: {
    label: "Fixed asset register",
    identity: ["code"],
    columns: [
      col("code", "Asset code", "text", { required: true, aliases: ["code", "asset id"] }),
      col("name", "Asset name", "text", { required: true, aliases: ["name", "asset"] }),
      col("costMinor", "Cost", "money", { required: true, aliases: ["cost", "gross block"] }),
      col("accDepMinor", "Accumulated depreciation", "money", { aliases: ["accumulated depreciation", "acc dep"], help: "As a positive amount." }),
      col("putToUse", "Put to use", "date", { required: true, aliases: ["put to use date", "capitalised on"] }),
      col("method", "Method", "enum", { values: ["linear", "degressive"], help: "linear (SLM) or degressive (WDV)." }),
      col("lifeYears", "Useful life (years)", "number", { required: true, aliases: ["life", "useful life"] }),
      col("assetAccount", "Asset account code", "text", { required: true }),
      col("accDepAccount", "Accumulated depreciation account code", "text", { required: true }),
    ],
  },
  journal_line: {
    label: "Journal lines",
    identity: [],
    columns: [
      col("voucherNo", "Voucher number", "text", { required: true, aliases: ["voucher", "voucher no", "journal number"] }),
      col("date", "Date", "date", { required: true }),
      col("account", "Account code", "text", { required: true, aliases: ["account", "ledger"] }),
      col("party", "Party code", "text", { aliases: ["party"] }),
      col("debitMinor", "Debit", "money", { aliases: ["debit", "dr"] }),
      col("creditMinor", "Credit", "money", { aliases: ["credit", "cr"] }),
      col("narration", "Narration", "text"),
      history,
    ],
  },
};

export type MappedVia = "saved" | "header";
export interface ColumnMapEntry {
  entityType: string;
  header: string;
  key: string;
}
export interface HeaderMapping {
  header: string;
  key: string | null;
  via: MappedVia | null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();

/** Maps each header to a template key: a saved entry first, then the key, label or an alias. One header per key. */
export function mapHeader(entityType: string, header: string[], saved: ColumnMapEntry[] = []): HeaderMapping[] {
  const t = TEMPLATES[entityType];
  const savedBy = new Map(saved.filter((e) => e.entityType === entityType).map((e) => [norm(e.header), e.key]));
  const byName = new Map<string, string>();
  for (const c of t?.columns ?? []) for (const n of [c.key, c.label, ...(c.aliases ?? [])]) if (!byName.has(norm(n))) byName.set(norm(n), c.key);
  const taken = new Set<string>();
  return header.map((h) => {
    const s = savedBy.get(norm(h));
    const key = s ?? byName.get(norm(h)) ?? null;
    if (!key || taken.has(key)) return { header: h, key: null, via: null };
    taken.add(key);
    return { header: h, key, via: s ? "saved" : "header" };
  });
}

export const missingRequired = (entityType: string, mapping: HeaderMapping[]) =>
  (TEMPLATES[entityType]?.columns ?? []).filter((c) => c.required && !mapping.some((m) => m.key === c.key)).map((c) => c.key);

const shape = (ruleId: string, path: string, message: string): StagingIssue => ({ code: ruleId, ruleId, severity: "block", path, message });

/** Reads one row's cells into template fields; a value that cannot be read stays out of fields and becomes an issue. */
export function normalizeRow(entityType: string, mapping: HeaderMapping[], cells: string[], dateFormat: DateFormat): { fields: Record<string, unknown>; issues: StagingIssue[] } {
  const columns = new Map(TEMPLATES[entityType].columns.map((c) => [c.key, c]));
  const fields: Record<string, unknown> = {};
  const issues: StagingIssue[] = [];
  mapping.forEach((m, i) => {
    if (!m.key) return;
    const c = columns.get(m.key)!;
    const text = (cells[i] ?? "").trim();
    if (!text) return;
    try {
      fields[c.key] = readValue(c, text, dateFormat);
    } catch (e) {
      const rule = c.type === "money" ? "MIG-SHAPE-MONEY" : c.type === "date" ? "MIG-SHAPE-DATE" : c.type === "currency" ? "MIG-SHAPE-CURRENCY" : "MIG-SHAPE-TYPE";
      issues.push(shape(rule, c.key, `${c.label}: ${e instanceof Error ? e.message : String(e)}`));
    }
  });
  for (const c of columns.values()) {
    if (c.required && fields[c.key] === undefined && !issues.some((x) => x.path === c.key)) issues.push(shape("MIG-SHAPE-REQUIRED", c.key, `${c.label} is required.`));
  }
  if (entityType === "journal_line") {
    fields.amountMinor = (Number(fields.debitMinor) || 0) - (Number(fields.creditMinor) || 0);
  }
  return { fields, issues };
}

function readValue(c: TemplateColumn, text: string, dateFormat: DateFormat): unknown {
  switch (c.type) {
    case "money": {
      const minor = Number(parseMoney(text)!.minor);
      if (!Number.isSafeInteger(minor)) throw new Error("amount is beyond the exact range");
      return minor;
    }
    case "date":
      return parseDate(text, dateFormat).toISOString().slice(0, 10);
    case "number": {
      const n = Number(text.replace(/,/g, "").replace(/%$/, ""));
      if (!Number.isFinite(n)) throw new Error(`"${text}" is not a number`);
      return n;
    }
    case "bool":
      if (/^(yes|y|true|1)$/i.test(text)) return true;
      if (/^(no|n|false|0)$/i.test(text)) return false;
      throw new Error(`"${text}" is not Yes or No`);
    case "currency":
      if (!/^[A-Za-z]{3}$/.test(text)) throw new Error(`"${text}" is not a 3-letter currency code`);
      return text.toUpperCase();
    case "enum": {
      const v = text.toLowerCase();
      if (!c.values!.includes(v)) throw new Error(`"${text}" is not one of ${c.values!.join(", ")}`);
      return v;
    }
    default:
      return text;
  }
}

/** The downloadable template: a header row of labels (CSV), plus a Notes sheet (XLSX). */
export async function templateFile(entityType: string, format: "csv" | "xlsx"): Promise<Buffer> {
  const t = TEMPLATES[entityType];
  const labels = t.columns.map((c) => c.label);
  if (format === "csv") return Buffer.from(`${labels.map((l) => (/[",]/.test(l) ? `"${l.replace(/"/g, '""')}"` : l)).join(",")}\r\n`);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(entityType);
  ws.addRow(labels).font = { bold: true };
  const notes = wb.addWorksheet("Notes");
  notes.addRow(["Column", "Required", "Type", "Notes"]).font = { bold: true };
  for (const c of t.columns) notes.addRow([c.label, c.required ? "Yes" : "No", c.values ? c.values.join(" / ") : c.type, c.help ?? ""]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
