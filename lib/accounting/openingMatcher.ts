/**
 * COA-08a (§67.5 flow 1, owner decision D16.8): reads an uploaded prior-year trial balance (xlsx or csv) and maps each
 * old ledger to an account of the tenant's chart with a confidence and a reason. Deterministic: no model call
 * (model-assisted mapping is COA-08b). Below 0.9 the row is highlighted for a person (§67.7).
 *
 * Order: the account code (authoritative unless the uploaded name clearly belongs to another element), then the name
 * (exact, ignoring a bracketed note, a small table of common Indian ledger names, token overlap), then the element the
 * name suggests (a candidate list, low confidence). Pure functions: the chart is passed in.
 */
import ExcelJS from "exceljs";

export type UploadRow = { line: number; code: string | null; name: string; debitMinor: number; creditMinor: number };
export type ChartAccount = { id: string; code: string; name: string; classId: string | null; element: string | null };
export type Candidate = { accountId: string; code: string; name: string; score: number };
export type RowMapping = UploadRow & { accountId: string | null; confidence: number; reason: string; candidates: Candidate[] };

export const CONFIDENT = 0.9;

export class TrialBalanceParseError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "TrialBalanceParseError";
  }
}

// ───────────────────────── parsing ─────────────────────────

/** "1,23,456.78", "(500)", "500 Cr", "-" → paise (debit-positive sign is not applied here). */
export function parseAmountMinor(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "number") return Math.round(raw * 100);
  if (typeof raw === "object" && raw && "result" in (raw as any)) return parseAmountMinor((raw as any).result);
  let s = String(raw).trim();
  if (!s || s === "-") return 0;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s);
  s = s.replace(/[()₹,\s]|rs\.?|inr/gi, "").replace(/^-/, "").replace(/(dr|cr)$/i, "");
  const n = Number(s);
  if (!Number.isFinite(n)) throw new TrialBalanceParseError(`"${raw}" is not an amount.`);
  return Math.round((negative ? -n : n) * 100);
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const HEAD = {
  code: /^(account\s*)?(code|no\.?|number|a\/c\s*no\.?)$/i,
  name: /^(account(\s*name)?|ledger(\s*name)?|particulars|name|description|account\s*head)$/i,
  debit: /^(debit|dr\.?|debit\s*\(?(₹|inr|rs)?\)?|closing\s*debit)$/i,
  credit: /^(credit|cr\.?|credit\s*\(?(₹|inr|rs)?\)?|closing\s*credit)$/i,
};

/** Rows of cells → upload rows: finds the header row (name + debit + credit columns), skips blank and total rows. */
export function rowsFromCells(cells: unknown[][]): UploadRow[] {
  const text = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" && "text" in (v as any) ? String((v as any).text) : String(v)).trim();
  const headerAt = cells.findIndex((r) => {
    const h = r.map(text);
    return h.some((c) => HEAD.name.test(c)) && h.some((c) => HEAD.debit.test(c)) && h.some((c) => HEAD.credit.test(c));
  });
  if (headerAt < 0) throw new TrialBalanceParseError("No header row with an account name, a Debit and a Credit column was found.");
  const header = cells[headerAt].map(text);
  const col = (re: RegExp) => header.findIndex((c) => re.test(c));
  const [ci, ni, di, ri] = [col(HEAD.code), col(HEAD.name), col(HEAD.debit), col(HEAD.credit)];
  const out: UploadRow[] = [];
  cells.slice(headerAt + 1).forEach((r, k) => {
    let name = text(r[ni]);
    let code = ci >= 0 ? text(r[ci]) || null : null;
    if (!code) {
      // "110210 Bank, current account" in one column
      const m = /^(\d{4,8})\s+(.+)$/.exec(name);
      if (m) { code = m[1]; name = m[2]; }
    }
    if (!name && !code) return;
    if (/^(grand\s+)?total\b/i.test(name) || /^(grand\s+)?total\b/i.test(code ?? "")) return;
    const debit = parseAmountMinor(r[di]);
    const credit = parseAmountMinor(r[ri]);
    // A negative debit is a credit and vice versa.
    const net = debit - credit;
    out.push({ line: headerAt + k + 2, code, name, debitMinor: Math.max(net, 0), creditMinor: Math.max(-net, 0) });
  });
  if (!out.length) throw new TrialBalanceParseError("The file has a header but no account rows.");
  return out;
}

export async function parseTrialBalance(buffer: Buffer, filename: string): Promise<UploadRow[]> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".csv")) return rowsFromCells(csvRows(buffer.toString("utf8").replace(/^﻿/, "")));
  if (lower.endsWith(".xlsx")) {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as any);
    } catch {
      throw new TrialBalanceParseError("The file could not be read as an Excel workbook.");
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new TrialBalanceParseError("The workbook has no sheet.");
    const cells: unknown[][] = [];
    ws.eachRow({ includeEmpty: true }, (row) => {
      const values = row.values as unknown[];
      cells.push(values.slice(1).map((v: any) => (v && typeof v === "object" && "result" in v ? v.result : v)));
    });
    return rowsFromCells(cells);
  }
  throw new TrialBalanceParseError("Upload an Excel (.xlsx) or CSV trial balance. PDF, Tally and Zoho imports come later (COA-08b).");
}

// ───────────────────────── matching ─────────────────────────

const STOP = new Set(["a", "an", "and", "the", "of", "for", "on", "to", "in", "net", "account", "ac", "a/c", "opening", "balance", "etc"]);
export const normalise = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const stripNote = (s: string) => s.replace(/\([^)]*\)/g, " ").replace(/,.*$/, " ");
const stem = (t: string) => (t.length > 4 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t);
const tokens = (s: string) => new Set(normalise(s).split(" ").filter((t) => t && !STOP.has(t)).map(stem));

function dice(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const t of x) if (y.has(t)) common++;
  return (2 * common) / (x.size + y.size);
}

/** Common Indian ledger names (Tally/Zoho) → the §67 class they belong to. */
const SYNONYMS: Array<[RegExp, string]> = [
  [/^sundry debtors?$|^debtors?$|^accounts? receivable$/, "trade_receivable"],
  [/^sundry creditors?$|^creditors?$|^accounts? payable$/, "trade_payable"],
  [/^cash$|^cash on hand$|^petty cash$/, "cash"],
  [/^profit and loss( a c)?$|^reserves? and surplus$|^surplus$/, "retained_earnings"],
  [/^share capital$|^paid up capital$/, "share_capital"],
  [/^proprietor s? capital$|^capital( account)?$/, "share_capital"],
];

/** The element an uploaded name points to, first match wins (contra accounts before their plain words). */
const ELEMENT_HINTS: Array<[RegExp, string]> = [
  [/accumulated depreciation|allowance|provision for (doubtful|bad|expected)/, "ASSET"],
  [/advance (income )?tax|tax (deducted|collected) at source receivable|input/, "ASSET"],
  [/tax liabilit|tax payable|provision for (income )?tax/, "LIABILITY"],
  [/income tax|tax expense|current tax|deferred tax (credit|charge|expense)/, "EXPENSE"],
  [/receivable|debtor|\bcash\b|\bbank\b|deposit|prepaid|\bassets?\b|work in progress|inventor|\bstock\b/, "ASSET"],
  [/payable|creditor|liabilit|\bloan|borrowing|provision/, "LIABILITY"],
  [/capital|reserve|retained|dividend|surplus|drawing/, "EQUITY"],
  [/revenue|\bsales\b|\bincome\b|\bgain\b/, "INCOME"],
  [/expense|\bcost|depreciation|salar|wage|\brent\b|interest on|\bfees?\b/, "EXPENSE"],
];
export function elementHint(name: string): string | null {
  const n = normalise(name);
  return ELEMENT_HINTS.find(([re]) => re.test(n))?.[1] ?? null;
}

function best(row: UploadRow, accounts: ChartAccount[], limit = 3): Candidate[] {
  return accounts
    .map((a) => ({ accountId: a.id, code: a.code, name: a.name, score: Math.max(dice(row.name, a.name), dice(stripNote(row.name), a.name)) }))
    .filter((c) => c.score > 0)
    .sort((x, y) => y.score - x.score || x.code.localeCompare(y.code))
    .slice(0, limit);
}

export function mapRow(row: UploadRow, chart: ChartAccount[]): RowMapping {
  const out = (accountId: string | null, confidence: number, reason: string, candidates: Candidate[] = []): RowMapping =>
    ({ ...row, accountId, confidence: Math.round(confidence * 100) / 100, reason, candidates });
  const hint = elementHint(stripNote(row.name)) ?? elementHint(row.name); // the note in brackets often names other things

  if (row.code) {
    const byCode = chart.find((a) => a.code === row.code);
    if (byCode) {
      if (hint && byCode.element && hint !== byCode.element) {
        return out(byCode.id, 0.6, `Code ${row.code} is ${byCode.name}, but "${row.name}" reads like ${hint.toLowerCase()}; check it.`, best(row, chart));
      }
      const same = normalise(byCode.name) === normalise(row.name);
      return out(byCode.id, same ? 0.99 : 0.95, same ? `Code and name match ${byCode.code} ${byCode.name}.` : `Code ${row.code} is ${byCode.name} (uploaded as "${row.name}").`);
    }
  }

  const n = normalise(row.name);
  const plain = normalise(stripNote(row.name));
  const exact = chart.filter((a) => normalise(a.name) === n || normalise(a.name) === plain);
  if (exact.length === 1) {
    return out(exact[0].id, n === normalise(exact[0].name) ? 0.97 : 0.93, `Name matches ${exact[0].code} ${exact[0].name}${n === normalise(exact[0].name) ? "" : " (ignoring the note in brackets)"}.`);
  }

  const syn = SYNONYMS.find(([re]) => re.test(plain));
  if (syn) {
    const ofClass = chart.filter((a) => a.classId === syn[1]);
    if (ofClass.length === 1) return out(ofClass[0].id, 0.92, `"${row.name}" is the usual name for ${ofClass[0].name} (${ofClass[0].code}).`);
  }

  const cands = best(row, hint ? chart.filter((a) => !a.element || a.element === hint) : chart);
  const top = cands[0];
  if (top && top.score >= 0.99 && (!cands[1] || cands[1].score < top.score)) {
    return out(top.accountId, 0.92, `Same words as ${top.code} ${top.name}.`, cands);
  }
  if (top && top.score >= 0.5) {
    const sure = 0.4 + 0.45 * top.score - (cands[1] && cands[1].score === top.score ? 0.1 : 0);
    return out(top.accountId, Math.min(sure, 0.85), `Closest name: ${top.code} ${top.name}${cands.length > 1 ? `; also ${cands.slice(1).map((c) => c.code).join(", ")}` : ""}.`, cands);
  }
  if (hint) {
    const ofElement = chart.filter((a) => a.element === hint);
    return out(null, 0.3, `"${row.name}" reads like ${hint.toLowerCase()}; pick the account.`, best(row, ofElement).length ? best(row, ofElement) : ofElement.slice(0, 3).map((a) => ({ accountId: a.id, code: a.code, name: a.name, score: 0 })));
  }
  return out(null, 0, `No account matches "${row.name}"; pick one.`, cands);
}

export function mapTrialBalance(rows: UploadRow[], chart: ChartAccount[]) {
  const mapped = rows.map((r) => mapRow(r, chart));
  const confident = mapped.filter((m) => m.accountId && m.confidence >= CONFIDENT).length;
  return { rows: mapped, confidentShare: mapped.length ? confident / mapped.length : 0 };
}
