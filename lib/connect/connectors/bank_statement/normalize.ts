/**
 * INT-10 bank statements (PRD §64.5 wave 1, §64.11, D23). HDFC, ICICI and SBI rows (CSV, XLS or PDF tables), and
 * MT940, all become one `Statement`, which must balance to the paisa or is rejected (AC-INT-10a): opening + lines =
 * closing, and every running balance the bank printed. Each line normalizes to `bank.line` with the UTR found in its
 * reference or narration, which is what payout matching (J4, §64.6) and bank arrival (§64.8) look for.
 * Pure (AC-INT-01b): no models, database or network.
 */
import { parseMoney, formatMinor } from "@/lib/parse/money";
import { parseDate } from "@/lib/parse/date";
import { csvRows } from "@/lib/parse/csv";
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

/** One line, signed from the account holder's side: a deposit is positive, a withdrawal negative. */
export type StatementLine = { date: string; amountMinor: number; balanceMinor: number | null; narration: string; ref: string };
export type Statement = { format: string; currency: string; openingMinor: number; closingMinor: number; lines: StatementLine[] };
/** The provider object of one line (what the raw event body holds). */
export type BankLineObject = StatementLine & { currency: string; format: string };

/** A statement that cannot be read or does not balance: the upload is refused (422) and nothing is stored. */
export class StatementError extends Error {}

type Col = "date" | "narration" | "ref" | "debit" | "credit" | "balance";
type Template = { id: string; dateFormat: "DD/MM/YY" | "DD/MM/YYYY" | "D MMM YYYY"; cols: Record<Col, string[]> };

// shortcut: column names and date formats follow each bank's netbanking export layout, not a recorded customer file;
// check them against the first real statement from each bank and add a template per variant (Axis, Kotak next, §64.11).
export const BANK_TEMPLATES: readonly Template[] = [
  { id: "hdfc", dateFormat: "DD/MM/YY", cols: { date: ["date"], narration: ["narration"], ref: ["chq ref no"], debit: ["withdrawal amt"], credit: ["deposit amt"], balance: ["closing balance"] } },
  { id: "icici", dateFormat: "DD/MM/YYYY", cols: { date: ["transaction date"], narration: ["transaction remarks"], ref: ["cheque number"], debit: ["withdrawal amount"], credit: ["deposit amount"], balance: ["balance"] } },
  { id: "sbi", dateFormat: "D MMM YYYY", cols: { date: ["txn date"], narration: ["description"], ref: ["ref no cheque no", "ref no"], debit: ["debit"], credit: ["credit"], balance: ["balance"] } },
];
const REQUIRED: Col[] = ["date", "narration", "debit", "credit", "balance"];
const OPENING = /^(opening balance|balance b f|balance brought forward)/;
const CLOSING = /^(closing balance|closing bal|balance c f|balance carried forward)/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const colOf = (row: string[], aliases: string[]) => row.findIndex((c) => aliases.some((a) => norm(c) === a || norm(c).startsWith(`${a} `)));
const rupees = (minor: number) => formatMinor(BigInt(minor));

function lineDate(text: string, f: Template["dateFormat"]): string | null {
  let s = text.trim();
  const yy = f === "DD/MM/YY" ? s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/) : null;
  if (yy) s = `${yy[1]}/${yy[2]}/20${yy[3]}`;
  const mon = f === "D MMM YYYY" ? s.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[a-z]*[\s-](\d{4})$/) : null;
  if (mon && MONTHS.includes(mon[2].toLowerCase())) s = `${mon[1]}/${MONTHS.indexOf(mon[2].toLowerCase()) + 1}/${mon[3]}`;
  try {
    return parseDate(s, "DD/MM/YYYY").toISOString().slice(0, 10); // a typed date cell arrives as ISO, which any format accepts
  } catch {
    return null;
  }
}

/** Amount cell → absolute paise; blank → null. A balance keeps its sign: "Dr" or a minus is an overdraft. */
function money(text: string | undefined, where: string, keepSign = false): number | null {
  const s = (text ?? "").trim();
  if (!s || s === "-") return null;
  let m;
  try {
    m = parseMoney(s)!;
  } catch {
    throw new StatementError(`${where}: "${s}" is not an amount.`);
  }
  const abs = Number(m.minor < BigInt(0) ? -m.minor : m.minor);
  if (!keepSign) return abs;
  return m.drCr ? (m.drCr === "Dr" ? -abs : abs) : Number(m.minor);
}
const tryMoney = (text: string | undefined) => {
  try {
    return money(text, "", true);
  } catch {
    return null;
  }
};

/** A labelled balance outside the table: the value after the label in its row, after a colon in its cell, or below it. */
function labelled(cells: string[][], rows: number[], re: RegExp): number | null {
  for (const i of rows) {
    for (let c = 0; c < cells[i].length; c++) {
      if (!re.test(norm(cells[i][c]))) continue;
      const after = cells[i][c].includes(":") ? cells[i][c].slice(cells[i][c].indexOf(":") + 1) : "";
      for (const v of [after, ...cells[i].slice(c + 1), cells[i + 1]?.[c]]) {
        const m = tryMoney(v);
        if (m !== null) return m;
      }
    }
  }
  return null;
}

/** Opening + lines = closing, and each printed running balance on the way (AC-INT-10a). Lines are put oldest first. */
export function checkBalance(s: Statement): Statement {
  if (!s.lines.length) throw new StatementError("The statement has no lines.");
  if (s.lines[0].date > s.lines[s.lines.length - 1].date) s.lines.reverse();
  let run = s.openingMinor;
  s.lines.forEach((l, i) => {
    run += l.amountMinor;
    if (l.balanceMinor !== null && l.balanceMinor !== run) {
      throw new StatementError(`Line ${i + 1} (${l.date}): the bank shows a balance of ${rupees(l.balanceMinor)}, but the opening balance and lines give ${rupees(run)}.`);
    }
  });
  if (run !== s.closingMinor) {
    throw new StatementError(`Opening ${rupees(s.openingMinor)} + lines ${rupees(run - s.openingMinor)} = ${rupees(run)}, not the closing balance ${rupees(s.closingMinor)}.`);
  }
  return s;
}

/** HDFC, ICICI or SBI rows (from CSV, XLS or PDF tables); the template is found by its header row. */
export function statementFromRows(rows: unknown[][]): Statement {
  const cells = rows.map((r) => r.map((c) => String(c ?? "").trim()));
  let t: Template | undefined;
  let headerAt = -1;
  for (const tpl of BANK_TEMPLATES) {
    headerAt = cells.findIndex((r) => REQUIRED.every((k) => colOf(r, tpl.cols[k]) >= 0));
    if (headerAt >= 0) {
      t = tpl;
      break;
    }
  }
  if (!t) throw new StatementError("No HDFC, ICICI or SBI statement header was found (date, narration, withdrawal, deposit and balance columns).");
  const head = cells[headerAt];
  const col = Object.fromEntries((Object.keys(t.cols) as Col[]).map((k) => [k, colOf(head, t.cols[k])])) as Record<Col, number>;
  const lines: StatementLine[] = [];
  let end = cells.length;
  for (let i = headerAt + 1; i < cells.length; i++) {
    const r = cells[i];
    const date = lineDate(r[col.date] ?? "", t.dateFormat);
    if (!date) {
      if (r.join("|") === head.join("|")) continue; // the header repeated on each PDF page
      if (lines.length) {
        end = i;
        break;
      }
      continue;
    }
    const dr = money(r[col.debit], `Row ${i + 1}`);
    const cr = money(r[col.credit], `Row ${i + 1}`);
    if (Boolean(dr) === Boolean(cr)) throw new StatementError(`Row ${i + 1}: a line needs exactly one of withdrawal and deposit.`);
    lines.push({ date, amountMinor: (cr ?? 0) - (dr ?? 0), balanceMinor: money(r[col.balance], `Row ${i + 1}`, true), narration: r[col.narration] ?? "", ref: col.ref >= 0 ? r[col.ref] ?? "" : "" });
  }
  const outside = [...Array(headerAt).keys(), ...Array.from({ length: cells.length - end }, (_, k) => end + k)];
  const openingMinor = labelled(cells, outside, OPENING);
  const closingMinor = labelled(cells, outside, CLOSING);
  if (openingMinor === null || closingMinor === null) {
    throw new StatementError("The statement has no opening or closing balance; upload the full statement, not a transaction list.");
  }
  return checkBalance({ format: t.id, currency: "INR", openingMinor, closingMinor, lines });
}

const mtAmount = (s: string) => money(s.replace(",", "."), "MT940 amount")!;
function mtBalance(v: string): { minor: number; currency: string } {
  const m = v.trim().match(/^([CD])\d{6}([A-Z]{3})([\d,]+)/);
  if (!m) throw new StatementError(`MT940 balance "${v.trim()}" is unreadable.`);
  return { minor: (m[1] === "D" ? -1 : 1) * mtAmount(m[3]), currency: m[2] };
}

/** SWIFT MT940: :60F:/:60M: opening, :61: lines with :86: narration, :62F:/:62M: closing (pages chain M balances). */
export function parseMt940(text: string): Statement {
  const fields: Array<[string, string]> = [];
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const f = line.match(/^:(\d{2}[A-Z]?):(.*)$/);
    if (f) fields.push([f[1], f[2]]);
    else if (fields.length && line.trim() && !/^-}?$/.test(line.trim())) fields[fields.length - 1][1] += `\n${line}`;
  }
  let opening: ReturnType<typeof mtBalance> | null = null;
  let closing: ReturnType<typeof mtBalance> | null = null;
  const lines: StatementLine[] = [];
  for (const [tag, v] of fields) {
    if (tag === "60F" || tag === "60M") opening ??= mtBalance(v);
    else if (tag === "62F" || tag === "62M") closing = mtBalance(v);
    else if (tag === "86" && lines.length) lines[lines.length - 1].narration = v.replace(/\n/g, " ").trim();
    else if (tag === "61") {
      const m = v.match(/^(\d{2})(\d{2})(\d{2})(?:\d{4})?(R?[CD])[A-Z]?([\d,]+)[NFS][A-Z0-9]{3}([^\n]*)/);
      if (!m) throw new StatementError(`MT940 line ":61:${v.split("\n")[0]}" is unreadable.`);
      const credit = m[4] === "C" || m[4] === "RD";
      lines.push({ date: `20${m[1]}-${m[2]}-${m[3]}`, amountMinor: (credit ? 1 : -1) * mtAmount(m[5]), balanceMinor: null, narration: "", ref: m[6].replace("//", " ").trim() });
    }
  }
  if (!opening || !closing) throw new StatementError("The MT940 file has no opening (:60F:) or closing (:62F:) balance.");
  return checkBalance({ format: "mt940", currency: opening.currency, openingMinor: opening.minor, closingMinor: closing.minor, lines });
}

/** A text statement: MT940 when it carries an opening balance tag, else bank CSV. */
export function readStatementText(text: string): Statement {
  const t = text.replace(/^\uFEFF/, "");
  return /^:60[FM]:/m.test(t) ? parseMt940(t) : statementFromRows(csvRows(t));
}

const UTR_ALNUM = /^[A-Z]{4}[0-9A-Z]\d{7,18}$/; // NEFT/RTGS: bank code + 1 + digits (an 11-character IFSC is too short)
const UTR_NUM = /^(?!0+$)\d{12,22}$/; // IMPS/UPI reference; only from the reference column (a narration number may be an account)
/** The transfer reference a payout carries (Razorpay `settlement_utr`). */
export function utrOf(ref: string, narration: string): string | null {
  const tokens = (s: string) => s.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const refTokens = tokens(ref);
  return [...refTokens, ...tokens(narration)].find((x) => UTR_ALNUM.test(x)) ?? refTokens.find((x) => UTR_NUM.test(x)) ?? null;
}

export function normalizeBankStatement(obj: ProviderObject, ctx: NormCtx): CanonicalEvent[] {
  if (obj.objectType !== "bank_line") return [];
  const l = obj.data as BankLineObject;
  const utr = utrOf(l.ref, l.narration);
  return [{
    type: "bank.line", tenantId: ctx.tenantId, entityId: ctx.entityId, connectionId: ctx.connectionId,
    // The line id is a content hash; the connection (one bank account) makes it unique in the workspace.
    source: { provider: "bank_statement", objectType: "bank_line", objectId: `${ctx.connectionId}:${obj.objectId}`, eventId: null },
    occurredAt: `${l.date}T06:30:00.000Z`, // noon IST of the statement day
    amountMinor: l.amountMinor, currency: l.currency,
    fields: {
      direction: l.amountMinor > 0 ? "credit" : "debit", utr, ref: l.ref.slice(0, 100) || null,
      // §64.9: no full account numbers in fields; a bare 9-18 digit run keeps its last 4 digits.
      narration: l.narration.replace(/\b\d{9,18}\b/g, (d) => (d === utr ? d : `XXXX${d.slice(-4)}`)).slice(0, 300),
      balanceMinor: l.balanceMinor, statement: l.format,
    },
  }];
}
