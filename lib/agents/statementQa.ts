import connectDB from "@/lib/db";
import { buildStatement, type Statement, type StatementRow, type StatementType } from "@/lib/accounting/statements/engine";
import { fiscalYearStartDay, isDay } from "@/lib/accounting/statements/periods";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";

export interface StatementCitation {
  index: number;
  statement: StatementType;
  statementLabel: string;
  rowId: string;
  rowLabel: string;
  accountCode?: string;
  amountMinor: number;
  amount: number;
  formattedAmount: string;
  cellKey: string;
  drillUrl: string;
  statementUrl: string;
  period: { from: string; to: string };
}

export interface StatementQaResult {
  matched: boolean;
  statement?: StatementType;
  period?: { from: string; to: string };
  answer?: string;
  citations: StatementCitation[];
  ledgerRevision?: string;
  source?: string;
  validations?: Statement["validations"];
}

const STATEMENT_LABELS: Record<StatementType, string> = {
  bs: "Balance Sheet",
  pl: "Profit & Loss",
  cf: "Cash Flow",
  tb: "Trial Balance",
};

function formatInr(amount: number): string {
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  return `${sign}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface ParsedStatementIntent {
  type: StatementType;
  targetKeywords: string[];
  preferredKind?: StatementRow["kind"][];
}

/**
 * Deterministically routes financial statement questions (`G7`: "What are our total assets?",
 * "total liabilities", "net profit", "total revenue", "operating cash flow", "trial balance", etc.)
 * to the Schedule III statement engine (`buildStatement`), avoiding guessed LLM figures.
 */
export function parseStatementQuestionIntent(question: string): ParsedStatementIntent | null {
  const q = question.toLowerCase().trim();
  if (!q) return null;

  // Balance Sheet metrics
  if (/\btotal\s+assets?\b|\bassets?\s+total\b|\bcurrent\s+assets?\b|\bnon[-\s]?current\s+assets?\b|\bfixed\s+assets?\b|\bcash\s+and\s+cash\s+equivalents?\b|\btrade\s+receivables?\b|\btrade\s+payables?\b|\btotal\s+liabilities?\b|\bliabilities?\s+and\s+equity\b|\btotal\s+equity\b|\bequity\s+and\s+liabilities?\b|\bretained\s+earnings?\b|\bbalance\s+sheet\b/i.test(q)) {
    const kws: string[] = [];
    if (/total\s+assets?|assets?\s+total/i.test(q)) kws.push("total assets", "assets");
    if (/current\s+assets?/i.test(q)) kws.push("current assets");
    if (/non[-\s]?current\s+assets?/i.test(q)) kws.push("non-current assets");
    if (/cash\s+and\s+cash/i.test(q)) kws.push("cash and cash equivalents");
    if (/receivable/i.test(q)) kws.push("trade receivables");
    if (/payable/i.test(q)) kws.push("trade payables");
    if (/total\s+liabilit/i.test(q)) kws.push("total liabilities", "liabilities");
    if (/total\s+equity/i.test(q)) kws.push("total equity", "equity");
    if (/retained\s+earnings?/i.test(q)) kws.push("retained earnings");
    if (/equity\s+and\s+liabilit/i.test(q)) kws.push("total equity and liabilities");
    if (kws.length === 0) kws.push("total assets", "total liabilities", "total equity");
    return { type: "bs", targetKeywords: kws, preferredKind: ["total", "section", "line"] };
  }

  // Profit & Loss metrics
  if (/\bp\s*&\s*l\b|\bprofit\s+(?:&|and)\s+loss\b|\bincome\s+statement\b|\btotal\s+(?:revenue|income)\b|\brevenue\s+from\s+operations?\b|\btotal\s+expenses?\b|\bnet\s+(?:profit|income|loss)\b|\bprofit\s+(?:for\s+the\s+period|before\s+tax)\b|\bemployee\s+benefits?\b/i.test(q)) {
    const kws: string[] = [];
    if (/total\s+(?:revenue|income)|revenue\s+from\s+operations/i.test(q)) kws.push("total income", "revenue from operations");
    if (/total\s+expenses?/i.test(q)) kws.push("total expenses", "expenses");
    if (/net\s+(?:profit|income|loss)|profit\s+for\s+the\s+period/i.test(q)) kws.push("profit for the period", "profit before tax");
    if (/profit\s+before\s+tax/i.test(q)) kws.push("profit before tax");
    if (/employee\s+benefits?/i.test(q)) kws.push("employee benefits");
    if (kws.length === 0) kws.push("total income", "total expenses", "profit for the period");
    return { type: "pl", targetKeywords: kws, preferredKind: ["total", "section", "line"] };
  }

  // Cash Flow metrics
  if (/\bcash\s*flow\b|\boperating\s+activit|\binvesting\s+activit|\bfinancing\s+activit|\bnet\s+(?:increase|decrease)\s+in\s+cash\b/i.test(q)) {
    const kws: string[] = [];
    if (/operating/i.test(q)) kws.push("operating");
    if (/investing/i.test(q)) kws.push("investing");
    if (/financing/i.test(q)) kws.push("financing");
    if (kws.length === 0) kws.push("operating", "investing", "financing");
    return { type: "cf", targetKeywords: kws, preferredKind: ["total", "section", "line"] };
  }

  // Trial Balance metrics
  if (/\btrial\s+balance\b|\btotal\s+debits?\b|\btotal\s+credits?\b/i.test(q)) {
    return { type: "tb", targetKeywords: ["total", "assets", "income"], preferredKind: ["total", "line"] };
  }

  return null;
}

export function resolveQuestionPeriod(question: string, explicitFrom?: string, explicitTo?: string): { from: string; to: string } {
  if (explicitFrom && isDay(explicitFrom) && explicitTo && isDay(explicitTo)) {
    return { from: explicitFrom, to: explicitTo };
  }
  const q = question.trim();
  const rangeMatch = q.match(/(\d{4}-\d{2}-\d{2})\s+(?:to|through|-)\s+(\d{4}-\d{2}-\d{2})/i);
  if (rangeMatch && isDay(rangeMatch[1]) && isDay(rangeMatch[2])) {
    return { from: rangeMatch[1], to: rangeMatch[2] };
  }
  const fyMatch = q.match(/\bFY\s*(\d{4})\s*[-/]\s*(\d{2,4})\b/i);
  if (fyMatch) {
    const startYr = Number(fyMatch[1]);
    return { from: `${startYr}-04-01`, to: `${startYr + 1}-03-31` };
  }
  const ymMatch = q.match(/\b(\d{4}-\d{2})\b/);
  if (ymMatch) {
    const [yr, mo] = ymMatch[1].split("-").map(Number);
    if (mo >= 1 && mo <= 12) {
      const endDay = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
      return {
        from: `${yr}-${String(mo).padStart(2, "0")}-01`,
        to: `${yr}-${String(mo).padStart(2, "0")}-${String(endDay).padStart(2, "0")}`,
      };
    }
  }
  const to = explicitTo && isDay(explicitTo) ? explicitTo : dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
  const from = explicitFrom && isDay(explicitFrom) ? explicitFrom : fiscalYearStartDay(to);
  return { from, to };
}

function matchStatementRows(statement: Statement, keywords: string[]): StatementRow[] {
  const scored: Array<{ row: StatementRow; score: number }> = [];
  for (const row of statement.rows) {
    if (!row.cells || row.cells.length === 0) continue;
    const labelLower = row.label.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (labelLower === kw) score = Math.max(score, 100);
      else if (labelLower.startsWith(kw)) score = Math.max(score, 85);
      else if (labelLower.includes(kw)) score = Math.max(score, 70);
    }
    if (score === 0) continue;
    if (row.kind === "total") score += 15;
    else if (row.kind === "section") score += 10;
    scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score || a.row.level - b.row.level);

  const unique: StatementRow[] = [];
  const seen = new Set<string>();
  for (const s of scored) {
    if (seen.has(s.row.id)) continue;
    seen.add(s.row.id);
    unique.push(s.row);
    if (unique.length >= 5) break;
  }

  if (unique.length === 0) {
    // Fallback to top totals/sections so statement summaries always return cited figures if posted rows exist.
    return statement.rows
      .filter((r) => (r.kind === "total" || r.kind === "section") && r.cells.length > 0)
      .slice(0, 4);
  }
  return unique;
}

/**
 * Answers a financial question using ONLY exact figures and cellKeys returned by `buildStatement()`
 * (backing `/api/finance/statements/:type`), emitting clickable citations + drill links (`AGT-06`/`G7`).
 */
export async function answerFinanceStatementQuestion(
  tenantId: string,
  question: string,
  options: { statementType?: StatementType; from?: string; to?: string } = {},
): Promise<StatementQaResult> {
  const parsed = options.statementType
    ? {
        type: options.statementType,
        targetKeywords: parseStatementQuestionIntent(question)?.targetKeywords ?? ["total"],
      }
    : parseStatementQuestionIntent(question);

  if (!parsed) {
    return { matched: false, citations: [] };
  }

  await connectDB();
  const period = resolveQuestionPeriod(question, options.from, options.to);
  const statement = await buildStatement({
    tenantId,
    type: parsed.type,
    from: period.from,
    to: period.to,
    columns: "total",
    compare: null,
    breakdown: [],
    filters: {},
  });

  const matchedRows = matchStatementRows(statement, parsed.targetKeywords);
  const statementLabel = STATEMENT_LABELS[parsed.type];
  const statementUrl = `/finance/accounting/statements/${parsed.type}?from=${period.from}&to=${period.to}`;

  const citations: StatementCitation[] = [];
  const bulletLines: string[] = [];

  for (const row of matchedRows) {
    const primaryCell = row.cells[row.cells.length - 1];
    if (!primaryCell || primaryCell.amount === null) continue;
    const idx = citations.length + 1;
    const amount = Number(primaryCell.amount);
    const amountMinor = primaryCell.amountMinor ?? Math.round(amount * 100);
    const formattedAmount = formatInr(amount);
    const drillUrl = `/api/finance/statements/drill?cellKey=${encodeURIComponent(primaryCell.cellKey)}`;

    citations.push({
      index: idx,
      statement: parsed.type,
      statementLabel,
      rowId: row.id,
      rowLabel: row.label,
      ...(row.accountCode ? { accountCode: row.accountCode } : {}),
      amountMinor,
      amount,
      formattedAmount,
      cellKey: primaryCell.cellKey,
      drillUrl,
      statementUrl,
      period,
    });
    bulletLines.push(
      `- **${row.label}**: ${formattedAmount} [${idx}] (${statementLabel}, ${period.from} to ${period.to})`,
    );
  }

  if (citations.length === 0) {
    return {
      matched: true,
      statement: parsed.type,
      period,
      answer: `No posted ledger figures were found on the **${statementLabel}** for ${period.from} to ${period.to}.`,
      citations: [],
      ledgerRevision: statement.stamp.ledgerRevision,
      source: statement.stamp.source,
      validations: statement.validations,
    };
  }

  const headline = citations[0];
  const citationFooter = citations
    .map((c) => `[${c.index}] ${c.statementLabel} — ${c.rowLabel} (${c.period.from}..${c.period.to}) · Drill: ${c.drillUrl}`)
    .join("\n");

  const answer =
    `Per the **${statementLabel}** (${period.from} to ${period.to}, basis: ${statement.stamp.source}): **${headline.rowLabel}** is **${headline.formattedAmount}** [1].\n\n` +
    `${bulletLines.join("\n")}\n\n` +
    `Sources:\n${citationFooter}`;

  return {
    matched: true,
    statement: parsed.type,
    period,
    answer,
    citations,
    ledgerRevision: statement.stamp.ledgerRevision,
    source: statement.stamp.source,
    validations: statement.validations,
  };
}

