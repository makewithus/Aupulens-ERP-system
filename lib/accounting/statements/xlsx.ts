/**
 * ACC-14 (PRD §66.5, owner decision D15.2): statement and drill exports as xlsx, built on the server with exceljs.
 *
 * Statement sheet: account rows hold numbers; line, section and total rows hold real Excel formulas (SUM of their
 * direct children, or the row formula the engine gives, e.g. `pl.total_income - pl.total_expenses`); variance
 * columns are `actual - comparative` and `(actual - comparative) / ABS(comparative)`. Every formula is evaluated
 * here on the engine's own integer paise first; one that would not reproduce the engine's figure is written as the
 * value instead, so the file always ties to the screen. The header stamp makes a printed file reproducible.
 */
import ExcelJS from "exceljs";
import { buildStyledXlsx, type ReportColumn } from "@/lib/export/styledWorkbook";
import type { Statement, StatementRow } from "./engine";

export const STATEMENT_TITLES: Record<Statement["stamp"]["statement"], string> = {
  pl: "Statement of profit and loss",
  bs: "Balance sheet",
  cf: "Cash flow statement",
  tb: "Trial balance",
};

const MONEY = '#,##0.00;[Red](#,##0.00);"-"';
const HEADER_ROW = 5;

type Term = { sign: 1 | -1; row?: number; special?: "positive" | "negative" };

/** Formula text → signed terms over row indexes; null if any part is not understood. */
function parseFormula(formula: string, rowIndex: Map<string, number>): Term[] | null {
  const special = formula.match(/^sum\((positive|negative) balances\)$/);
  if (special) return [{ sign: 1, special: special[1] as "positive" | "negative" }];
  const terms: Term[] = [];
  const re = /\s*([+-])?\s*(?:sum\(\s*([a-z]+\.[a-z0-9_.]+)\s*\)|([a-z]+\.[a-z0-9_.]+))\s*/gy;
  let pos = 0;
  for (let m = re.exec(formula); m && m.index === pos; m = re.exec(formula)) {
    if (!m[1] && terms.length) return null; // two ids with no operator between them
    terms.push({ sign: m[1] === "-" ? -1 : 1, row: rowIndex.get(m[2] ?? m[3]) ?? -1 }); // -1: row not shown (zero)
    pos = re.lastIndex;
  }
  return pos === formula.length && terms.length ? terms : null;
}

/**
 * Children of row i: its shallowest descendants (cash-flow sections hold their lines two levels down). A total row
 * repeats its own section, so it is never a child.
 */
function directChildren(rows: StatementRow[], i: number): number[] {
  const desc: number[] = [];
  for (let j = i + 1; j < rows.length && rows[j].level > rows[i].level; j++) if (rows[j].kind !== "total") desc.push(j);
  const top = Math.min(...desc.map((j) => rows[j].level));
  return desc.filter((j) => rows[j].level === top);
}

/** Consecutive row numbers collapse into ranges: SUM(B7:B40,B44). */
function sumOf(col: string, excelRows: number[]): string {
  const parts: string[] = [];
  for (let k = 0; k < excelRows.length; ) {
    let e = k;
    while (e + 1 < excelRows.length && excelRows[e + 1] === excelRows[e] + 1) e++;
    parts.push(e === k ? `${col}${excelRows[k]}` : `${col}${excelRows[k]}:${col}${excelRows[e]}`);
    k = e + 1;
  }
  return `SUM(${parts.join(",")})`;
}

/** The plan for one row: how its money cells are written. */
function rowPlans(s: Statement) {
  const rowIndex = new Map(s.rows.map((r, i) => [r.id, i]));
  const accountRows = s.rows.flatMap((r, i) => (r.kind === "account" ? [i] : []));
  const minor = (ri: number, ci: number) => s.rows[ri]?.cells[ci]?.amountMinor ?? 0;
  return s.rows.map((r, i) => {
    const children = directChildren(s.rows, i);
    const terms = r.formula ? parseFormula(r.formula, rowIndex) : null;
    /** Evaluate the plan on paise for column ci; null when the row is written as values. */
    const evalMinor = (ci: number): number | null => {
      if (r.kind === "account") return null;
      if (terms) {
        return terms.reduce((acc, t) => {
          if (t.special) return acc + accountRows.reduce((x, a) => x + (t.special === "positive" ? Math.max(minor(a, ci), 0) : Math.max(-minor(a, ci), 0)), 0);
          return acc + t.sign * (t.row! >= 0 ? minor(t.row!, ci) : 0);
        }, 0);
      }
      if (!r.formula && children.length) return children.reduce((x, c) => x + minor(c, ci), 0);
      return null;
    };
    return { children, terms, evalMinor };
  });
}

export async function statementToXlsx(s: Statement, opts: { generatedAt?: Date; showCodes?: boolean } = {}): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Aupulens ERP";
  wb.created = opts.generatedAt ?? new Date();
  const title = STATEMENT_TITLES[s.stamp.statement];
  const ws = wb.addWorksheet(title.slice(0, 31), { views: [{ state: "frozen", xSplit: 1, ySplit: HEADER_ROW }] });
  const letter = (ci: number) => ws.getColumn(ci + 2).letter;
  const excelRow = (ri: number) => HEADER_ROW + 1 + ri;

  ws.getCell("A1").value = title;
  ws.getCell("A1").font = { size: 14, bold: true };
  const st = s.stamp;
  ws.getCell("A2").value = `${st.from} to ${st.to} · ${st.columns} columns${st.compare ? ` · compared with ${st.compare.replace("_", " ")}` : ""}${st.breakdown.length ? ` · by ${st.breakdown.join(", ")}` : ""} · basis ${st.basis} · ${st.currency}`;
  ws.getCell("A3").value = `As of ${(opts.generatedAt ?? new Date()).toISOString()} · ledger revision ${st.ledgerRevision} · mapping ${st.mappingVersion} · source ${st.source}${Object.keys(st.filters).length ? ` · filters ${JSON.stringify(st.filters)}` : ""}`;
  ws.getCell("A4").value = s.status === "OK" ? (s.validations.length ? `Warnings: ${s.validations.map((v) => v.code).join(", ")}` : null) : `NOT FINAL (${s.validations.filter((v) => v.level === "error").map((v) => v.code).join(", ")})`;
  for (const a of ["A2", "A3", "A4"]) ws.getCell(a).font = { size: 9, italic: true, color: { argb: s.status === "OK" || a !== "A4" ? "FF6B7280" : "FFB91C1C" } };

  const header = ws.getRow(HEADER_ROW);
  header.getCell(1).value = "Particulars";
  s.columns.forEach((c, ci) => (header.getCell(ci + 2).value = c.label));
  header.font = { bold: true };
  header.eachCell((c) => (c.border = { bottom: { style: "thin" } }));

  const plans = rowPlans(s);
  const colIndex = new Map(s.columns.map((c, i) => [c.id, i]));
  s.rows.forEach((r, ri) => {
    const row = ws.getRow(excelRow(ri));
    const label = r.kind === "account" && !opts.showCodes && r.accountCode ? r.label.replace(`${r.accountCode} `, "") : r.label;
    row.getCell(1).value = label;
    row.getCell(1).alignment = { indent: Math.min(r.level, 15) };
    if (r.kind !== "account") row.font = { bold: r.kind !== "line" };
    const plan = plans[ri];
    s.columns.forEach((c, ci) => {
      const cell = row.getCell(ci + 2);
      const amount = r.cells[ci]?.amount ?? null;
      if (c.kind === "variance" || c.kind === "variance_pct") {
        const base = c.id.replace(/\.(var|varpct)$/, "");
        const A = `${letter(colIndex.get(base)!)}${excelRow(ri)}`;
        const B = `${letter(colIndex.get(`${base}.cmp`)!)}${excelRow(ri)}`;
        cell.value = c.kind === "variance"
          ? { formula: `${A}-${B}`, result: amount ?? 0 }
          : { formula: `IF(${B}=0,"",(${A}-${B})/ABS(${B}))`, result: amount === null ? "" : amount / 100 };
        cell.numFmt = c.kind === "variance" ? MONEY : "0.00%";
        return;
      }
      cell.numFmt = MONEY;
      const own = r.cells[ci]?.amountMinor ?? 0;
      const evaluated = plan.evalMinor(ci);
      if (evaluated === null || evaluated !== own) {
        cell.value = amount; // account row, or a plan that would not tie: the engine's figure
        return;
      }
      const L = letter(ci);
      let f: string;
      if (plan.terms?.[0].special) {
        f = specialSum(plan.terms[0].special, L, s, excelRow);
      } else if (plan.terms) {
        f = plan.terms
          .map((t, k) => `${t.sign < 0 ? "-" : k === 0 ? "" : "+"}${t.row! >= 0 ? `${L}${excelRow(t.row!)}` : "0"}`)
          .join("");
      } else {
        f = sumOf(L, plan.children.map(excelRow));
      }
      cell.value = { formula: f, result: amount ?? 0 };
    });
  });

  ws.getColumn(1).width = 60;
  s.columns.forEach((_, ci) => (ws.getColumn(ci + 2).width = 18));
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

/** Trial balance totals: debit balances = SUMIF over the account rows > 0; credit balances = -SUMIF(< 0). */
function specialSum(kind: "positive" | "negative", L: string, s: Statement, excelRow: (i: number) => number): string {
  const accts = s.rows.flatMap((r, i) => (r.kind === "account" ? [excelRow(i)] : []));
  if (!accts.length) return "0";
  const ranges = sumOf(L, accts).slice(4, -1).split(",");
  return ranges.map((rg) => (kind === "positive" ? `SUMIF(${rg},">0")` : `-SUMIF(${rg},"<0")`)).join("+") || "0";
}

/** Drill levels and the account ledger: one table, money as numbers, with a stamp and a truncation note. */
export async function tableToXlsx(input: {
  title: string;
  stamp: string;
  columns: ReportColumn[];
  rows: unknown[][];
  totals?: Record<number, "sum">;
  truncated?: boolean;
}): Promise<Uint8Array> {
  const note = input.truncated ? " · TRUNCATED: only the first 10,000 lines are in this file; narrow the period to export the rest" : "";
  return buildStyledXlsx({ title: input.title, subtitle: `${input.stamp}${note}`, columns: input.columns, rows: input.rows as any[][], totals: input.totals });
}
