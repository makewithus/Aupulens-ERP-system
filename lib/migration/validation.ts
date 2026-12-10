/**
 * Validation engine — integrity checks before anything is written.
 *
 * Given a job's rows + mapping, produces per-row issues (errors block the row,
 * warnings don't) plus in-file duplicate detection. Cross-collection duplicate
 * detection against existing tenant records is done in importer.ts (it needs DB
 * access); this file is pure and unit-testable.
 */

import {
  getEntitySchema,
  type EntitySchema,
  type FieldValidator,
} from "@/lib/migration/entitySchemas";
import { minorToMajor, parseMoney } from "@/lib/parse/money";
import { isDateFormat, parseDate, type DateFormat } from "@/lib/parse/date";

/** Signed rupees for a business-rule check; NaN when blank or unreadable (the format check reports those). */
function amountValue(value: string | undefined): number {
  try {
    const parsed = parseMoney(value);
    return parsed ? minorToMajor(parsed.minor) : NaN;
  } catch {
    return NaN;
  }
}

/** Journal line amount in paise: blank is 0, unreadable is null. */
function lineMinor(value: unknown): bigint | null {
  try {
    return parseMoney(value)?.minor ?? BigInt(0);
  } catch {
    return null;
  }
}

export interface ValidationIssue {
  rowIndex: number;
  field?: string;
  severity: "error" | "warning";
  message: string;
}

export interface ValidationResult {
  errorCount: number;
  warningCount: number;
  duplicateCount: number;
  issues: ValidationIssue[];
}

// Indian GSTIN: 2-digit state code + 10-char PAN + entity digit + 'Z' + checksum.
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Valid Indian GST state codes are 01–38 (plus 97 for "Other Territory").
const VALID_STATE_CODES = new Set(
  Array.from({ length: 38 }, (_, i) => String(i + 1).padStart(2, "0")).concat(["97"]),
);
const OPTIONAL_MISSING_WARNING_FIELDS = new Set(["email", "phone", "mobile", "contactEmail", "brand", "category"]);

/** True when the entity has a required date field or an optional date field present in `mapping` (MIG-01). */
export function entityNeedsDateFormat(entity: string, mapping?: Record<string, string>): boolean {
  return !!getEntitySchema(entity)?.fields.some(
    (f) => f.validate === "date" && (f.required || (mapping !== undefined && Boolean(mapping[f.key]))),
  );
}

/** Pull the canonical value for a target field out of a raw source row. */
export function mapValue(
  row: Record<string, unknown>,
  mapping: Record<string, string>,
  fieldKey: string,
): string {
  const col = mapping[fieldKey];
  if (!col) return "";
  const v = row[col];
  if (v === null || v === undefined) return "";
  const value = String(v).trim();
  if (["phone", "mobile"].includes(fieldKey)) {
    return normalizePhoneLikeValue(value);
  }
  return value;
}

export function normalizePhoneLikeValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(trimmed)) {
    const expanded = Number(trimmed);
    if (Number.isFinite(expanded)) return expanded.toFixed(0);
  }
  return trimmed;
}

function normalizeHeader(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function fallbackSourceValue(
  entity: string,
  fieldKey: string,
  row: Record<string, unknown>,
  candidates: string[],
): string {
  const extraCandidates = [...candidates];
  if (entity === "product" && fieldKey === "name") {
    extraCandidates.push("sku", "SKU", "product_id", "product id", "productid", "item_code", "item code", "itemcode");
  }
  if (entity === "product" && fieldKey === "sourceId") {
    extraCandidates.push("sku", "SKU");
  }
  if (entity === "vendor" && fieldKey === "name") {
    extraCandidates.push("vendor_id", "vendorid", "vendor id");
  }
  const wanted = new Set(extraCandidates.map(normalizeHeader));
  for (const [key, value] of Object.entries(row)) {
    if (!wanted.has(normalizeHeader(key))) continue;
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

/** Build the full canonical record { fieldKey: value } for a row. */
export function toCanonicalRecord(
  schema: EntitySchema,
  row: Record<string, unknown>,
  mapping: Record<string, string>,
): Record<string, string> {
  const rec: Record<string, string> = {};
  for (const f of schema.fields) {
    const mapped = mapValue(row, mapping, f.key);
    rec[f.key] = mapped || fallbackSourceValue(schema.entity, f.key, row, [f.key, f.label, ...f.aliases]);
  }
  return rec;
}

function checkFormat(validator: FieldValidator, value: string, dateFormat?: DateFormat | null): string | null {
  switch (validator) {
    case "nonEmpty":
      return value.trim() ? null : "must not be empty";
    case "email":
      return EMAIL_RE.test(value) ? null : "is not a valid email address";
    case "phone":
      return /\d/.test(value) ? null : "does not contain any digits";
    case "number":
      return Number.isNaN(Number(value.replace(/,/g, ""))) ? "is not a number" : null;
    case "money":
      try {
        parseMoney(value);
        return null;
      } catch {
        return "is not a valid amount (use digits with Indian or Western grouping, up to 2 decimals, optional ₹ and Dr/Cr)";
      }
    case "date":
      try {
        parseDate(value, dateFormat);
        return null;
      } catch (err) {
        return isDateFormat(dateFormat) ? `is not a valid ${dateFormat} calendar date` : (err as Error).message;
      }
    case "gstin": {
      const up = value.toUpperCase();
      if (!GSTIN_RE.test(up)) return "is not a valid GSTIN (format check failed)";
      if (!VALID_STATE_CODES.has(up.slice(0, 2))) return "has an invalid GST state code";
      return null;
    }
    default:
      return null;
  }
}

/** Composite dedupe signature for a row (lowercased, joined non-empty keys). */
export function dedupeSignature(
  schema: EntitySchema,
  record: Record<string, string>,
): string | null {
  const parts = schema.dedupeKeys
    .map((k) => record[k]?.trim().toLowerCase())
    .filter((v): v is string => !!v);
  return parts.length ? parts.join("|") : null;
}

export function validateRows(
  entity: string,
  rows: Record<string, unknown>[],
  mapping: Record<string, string>,
  dateFormat?: DateFormat | null,
): ValidationResult {
  const schema = getEntitySchema(entity);
  const issues: ValidationIssue[] = [];
  if (!schema) {
    return { errorCount: 1, warningCount: 0, duplicateCount: 0, issues: [{ rowIndex: -1, severity: "error", message: `Unknown entity type "${entity}"` }] };
  }

  // Required-field mapping check (structural, not per-row): a required field with
  // no mapped column at all is a single hard error.
  for (const f of schema.fields) {
    if (f.required && !mapping[f.key]) {
      issues.push({ rowIndex: -1, field: f.key, severity: "error", message: `Required field "${f.label}" is not mapped to any column.` });
    }
  }

  if (entityNeedsDateFormat(entity, mapping) && !isDateFormat(dateFormat)) {
    issues.push({ rowIndex: -1, severity: "error", message: "Declare the file's date format (DD/MM/YYYY, MM/DD/YYYY, YYYY-MM-DD or YYYYMMDD) before validating or importing." });
  }

  const seen = new Map<string, number>();
  let duplicateCount = 0;

  rows.forEach((row, rowIndex) => {
    const rec = toCanonicalRecord(schema, row, mapping);

    for (const f of schema.fields) {
      const value = rec[f.key];
      if (f.required && !value) {
        issues.push({ rowIndex, field: f.key, severity: "error", message: `${f.label} is required but empty.` });
        continue;
      }
      if (!f.required && mapping[f.key] && !value && OPTIONAL_MISSING_WARNING_FIELDS.has(f.key)) {
        issues.push({ rowIndex, field: f.key, severity: "warning", message: `${f.label} is blank.` });
        continue;
      }
      if (value && f.validate) {
        const err = checkFormat(f.validate, value, dateFormat);
        if (err) {
          const severity = f.validate === "date" || f.validate === "email" || f.validate === "money" ? "error" : "warning";
          issues.push({ rowIndex, field: f.key, severity, message: `${f.label} ${err}.` });
        }
      }
    }

    const sig = dedupeSignature(schema, rec);
    if (sig) {
      if (seen.has(sig)) {
        duplicateCount += 1;
        issues.push({ rowIndex, severity: "warning", message: `Duplicate of row ${seen.get(sig)! + 1} within the file (same ${schema.dedupeKeys.join("/")}).` });
      } else {
        seen.set(sig, rowIndex);
      }
    }

    // Business Rules
    const bizIssues = validateBusinessRules(entity, rec);
    for (const msg of bizIssues) {
      issues.push({ rowIndex, severity: "error", message: msg });
    }
  });

  return {
    errorCount: issues.filter((i) => i.severity === "error").length,
    warningCount: issues.filter((i) => i.severity === "warning").length,
    duplicateCount,
    issues,
  };
}

function validateBusinessRules(entity: string, rec: Record<string, string>): string[] {
  const issues: string[] = [];

  if (entity === "salesInvoice" || entity === "purchaseInvoice") {
    const total = amountValue(rec.totalAmount);
    if (!isNaN(total) && total < 0) {
      issues.push("Invoice total amount cannot be negative.");
    }
    if (rec.status && !["draft", "open", "posted", "saved", "sent", "partially paid", "partially_paid", "paid", "cancelled", "overdue"].includes(rec.status.toLowerCase())) {
      issues.push(`Invalid invoice status: ${rec.status}. Expected draft, open, sent, partially paid, paid, cancelled, or overdue.`);
    }
  }

  if (entity === "payment") {
    const amt = amountValue(rec.amount);
    if (!isNaN(amt) && amt <= 0) {
      issues.push("Payment amount must be strictly greater than zero.");
    }
    if (!rec.partyName && !rec.invoiceSourceId) {
      issues.push("Payment must reference either a customer/vendor or an invoice.");
    }
    if (rec.type && !["receipt", "payment", "customer receipt", "inbound", "inbound receipt", "cleared", "paid", "posted", "received", "reconciled", "bank transfer", "banktransfer", "upi", "cash", "cheque", "check", "neft", "rtgs", "imps", "card", "online"].includes(rec.type.toLowerCase())) {
      issues.push("Payment type must be either 'receipt' or 'payment'.");
    }
  }

  if (entity === "product") {
    const name = rec.name.toLowerCase();
    const sourceId = rec.sourceId.toLowerCase();
    const hasStrongProductSignal = Boolean(
      rec.sku ||
      rec.category ||
      rec.subcategory ||
      rec.brand ||
      rec.stockQuantity ||
      rec.salesPrice ||
      rec.cost,
    );
    const accountingNameTokens = [
      "monthly depreciation",
      "depreciation",
      "bank service charge",
      "payment against",
      "journal",
      "voucher",
      "ledger",
      "opening balance",
      "closing balance",
      "round off",
      "tds",
      "gst payable",
      "salary",
      "rent",
      "commission",
      "interest",
    ];
    const accountingSourceIdPattern = /^(dep|bank|pay|jrn|jrnl|jv|vch|voucher|mig)[-_]/i;
    if (
      (!hasStrongProductSignal && accountingNameTokens.some((token) => name.includes(token))) ||
      (accountingSourceIdPattern.test(sourceId) && accountingNameTokens.some((token) => name.includes(token)))
    ) {
      issues.push("This row looks like a financial/accounting transaction, not a product master. Import it through the appropriate accounting entity instead of Products.");
    }

    const price = amountValue(rec.salesPrice);
    if (!isNaN(price) && price < 0) {
      issues.push("Product sales price cannot be negative.");
    }
    const stock = Number(rec.stockQuantity?.replace(/,/g, ""));
    if (!isNaN(stock) && stock < 0) {
      issues.push("Product stock quantity cannot be negative.");
    }
  }

  if (entity === "salesOrder") {
    const total = amountValue(rec.totalAmount);
    if (!isNaN(total) && total < 0) issues.push("Sales order total amount cannot be negative.");
  }

  if (entity === "salesOrderLine") {
    const qty = Number(rec.qty?.replace(/,/g, ""));
    const unitPrice = amountValue(rec.unitPrice);
    if (!isNaN(qty) && qty <= 0) issues.push("Sales order line quantity must be greater than zero.");
    if (!isNaN(unitPrice) && unitPrice < 0) issues.push("Sales order line unit price cannot be negative.");
  }

  if (entity === "journalEntry") {
    let lines: any[] = [];
    try {
      const parsed = JSON.parse(rec.linesJson || "");
      if (!Array.isArray(parsed) || parsed.length < 2) {
        issues.push("Journal entry must contain at least two lines.");
      } else {
        lines = parsed;
      }
    } catch {
      issues.push("Journal lines are malformed; expected generated JSON line data.");
    }

    const zero = BigInt(0);
    let debits = zero;
    let credits = zero;
    const lineNumbers = new Set<string>();
    for (const [index, line] of lines.entries()) {
      const debit = lineMinor(line.debit_inr);
      const credit = lineMinor(line.credit_inr);
      if (!String(line.account_code ?? "").trim()) issues.push(`Journal line ${index + 1} has no account code.`);
      if (debit === null || credit === null || debit < zero || credit < zero || (debit > zero && credit > zero) || debit + credit <= zero) {
        issues.push(`Journal line ${index + 1} must have one non-negative debit or credit amount.`);
      }
      if (line.line_no !== undefined && line.line_no !== "") {
        const lineNo = String(line.line_no);
        if (lineNumbers.has(lineNo)) issues.push(`Journal line number ${lineNo} is duplicated.`);
        lineNumbers.add(lineNo);
      }
      if (debit !== null && debit >= zero) debits += debit;
      if (credit !== null && credit >= zero) credits += credit;
    }
    if (lines.length >= 2 && debits !== credits) {
      issues.push(`Journal entry is out of balance (debits ${minorToMajor(debits).toFixed(2)}, credits ${minorToMajor(credits).toFixed(2)}).`);
    }
    const normalizedStatus = rec.status?.trim().toLowerCase();
    if (normalizedStatus && !["posted", "draft", "cancelled"].includes(normalizedStatus)) {
      issues.push(`Unsupported journal status: ${rec.status}. Expected Posted, Draft, or Cancelled.`);
    }
  }

  return issues;
}
