import connectDB from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import { buildStatement, type Statement, type StatementRow, type StatementType } from "@/lib/accounting/statements/engine";
import { fiscalYearStartDay, isDay } from "@/lib/accounting/statements/periods";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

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
  drivers?: Array<{
    rowId: string;
    label: string;
    accountId?: string;
    accountCode?: string;
    priorAmount: number;
    currentAmount: number;
    deltaAmount: number;
    deltaMinor: number;
    cellKey: string;
    drillUrl: string;
  }>;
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
  mode?: "cited" | "variance";
  direction?: "rise" | "drop" | "any";
  scope?: "operating_expenses" | "expenses" | "revenue";
}

const MONTH_NAMES: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function monthBounds(year: number, month1To12: number): { from: string; to: string } {
  const endDay = new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
  return {
    from: `${year}-${String(month1To12).padStart(2, "0")}-01`,
    to: `${year}-${String(month1To12).padStart(2, "0")}-${String(endDay).padStart(2, "0")}`,
  };
}

function priorMonthBounds(year: number, month1To12: number): { from: string; to: string } {
  return month1To12 === 1 ? monthBounds(year - 1, 12) : monthBounds(year, month1To12 - 1);
}

/**
 * Deterministically routes financial statement questions (`G7`: "What are our total assets?",
 * and `EXP-AT-004`: "Why did operating expenses rise in October?") to the Schedule III statement engine.
 */
export function parseStatementQuestionIntent(question: string): ParsedStatementIntent | null {
  const q = question.toLowerCase().trim();
  if (!q) return null;

  // Variance / "Why did expenses rise in October?" (`EXP-AT-004`)
  const isVarianceQuestion =
    /\bwhy\b.*\b(rose|risen|rise|increas|higher|up|spike|jump|drop|fell|fall|decreas|lower|down|chang|mov)\b/i.test(q) ||
    /\bwhat\s+(?:drove|caused)\b.*\b(expense|opex|cost|revenue|income|margin)\b/i.test(q);
  if (isVarianceQuestion) {
    const direction: "rise" | "drop" | "any" =
      /\b(drop|fell|fall|decreas|lower|down)\b/i.test(q)
        ? "drop"
        : /\b(rose|risen|rise|increas|higher|up|spike|jump)\b/i.test(q)
          ? "rise"
          : "any";
    const scope: ParsedStatementIntent["scope"] =
      /\b(?:revenue|income|sales)\b/i.test(q)
        ? "revenue"
        : /\boperating\s+expense|\bopex\b/i.test(q)
          ? "operating_expenses"
          : "expenses";
    return {
      type: "pl",
      mode: "variance",
      direction,
      scope,
      targetKeywords: scope === "revenue" ? ["revenue from operations", "total income"] : ["other expenses", "total expenses"],
    };
  }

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

async function resolveVarianceTargetMonth(
  tenantId: string,
  question: string,
  explicitTo?: string,
): Promise<{ prior: { from: string; to: string }; target: { from: string; to: string } }> {
  const ym = question.match(/\b(20\d{2})-(0?[1-9]|1[0-2])\b/);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    return { prior: priorMonthBounds(y, m), target: monthBounds(y, m) };
  }

  let matchedMonth: number | null = null;
  const monthTokenMatch = question.toLowerCase().match(
    /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\b(?:\s+(20\d{2}))?/i,
  );
  if (monthTokenMatch) {
    matchedMonth = MONTH_NAMES[monthTokenMatch[1].toLowerCase()] ?? null;
    if (matchedMonth && monthTokenMatch[2]) {
      const y = Number(monthTokenMatch[2]);
      return { prior: priorMonthBounds(y, matchedMonth), target: monthBounds(y, matchedMonth) };
    }
  }

  const todayDay = explicitTo && isDay(explicitTo) ? explicitTo : dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
  const fyStartYear = Number(fiscalYearStartDay(todayDay).slice(0, 4));
  const fallbackYear = matchedMonth ? (matchedMonth >= 4 ? fyStartYear : fyStartYear + 1) : Number(todayDay.slice(0, 4));
  const targetMonth = matchedMonth ?? Number(todayDay.slice(5, 7));

  if (matchedMonth) {
    const candidate = monthBounds(fallbackYear, targetMonth);
    const hasCurrent = await JournalEntry.exists({
      tenantId,
      status: DOCUMENT_STATUS.POSTED,
      "header.date": { $gte: new Date(`${candidate.from}T00:00:00+05:30`), $lte: new Date(`${candidate.to}T23:59:59.999+05:30`) },
    });
    if (!hasCurrent) {
      const latestMatch = await JournalEntry.findOne({
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        $expr: { $eq: [{ $month: { date: "$header.date", timezone: BUSINESS_TIMEZONE } }, targetMonth] },
      })
        .sort({ "header.date": -1 })
        .select("header.date")
        .lean<{ header?: { date?: Date } } | null>();
      if (latestMatch?.header?.date) {
        const y = Number(dateInTimeZone(new Date(latestMatch.header.date), BUSINESS_TIMEZONE).slice(0, 4));
        return { prior: priorMonthBounds(y, targetMonth), target: monthBounds(y, targetMonth) };
      }
    }
  }

  return { prior: priorMonthBounds(fallbackYear, targetMonth), target: monthBounds(fallbackYear, targetMonth) };
}

async function answerVarianceQuestion(
  tenantId: string,
  question: string,
  parsed: ParsedStatementIntent,
  options: { from?: string; to?: string },
): Promise<StatementQaResult> {
  const { prior, target } = await resolveVarianceTargetMonth(tenantId, question, options.to);
  const statement = await buildStatement({
    tenantId,
    type: "pl",
    from: prior.from,
    to: target.to,
    columns: "month",
    compare: null,
    breakdown: [],
    filters: {},
  });

  if (statement.columns.length < 2) {
    return {
      matched: true,
      statement: "pl",
      period: target,
      answer: `Not enough monthly columns were found on the Profit & Loss statement to explain changes between ${prior.from} and ${target.to}.`,
      citations: [],
      drivers: [],
      ledgerRevision: statement.stamp.ledgerRevision,
      source: statement.stamp.source,
      validations: statement.validations,
    };
  }

  const priorColIdx = statement.columns.length - 2;
  const targetColIdx = statement.columns.length - 1;
  // StatementRow entries omit parentId and instead carry outline `level` in render order.
  const stack: Array<{ level: number; label: string }> = [];
  const rowPaths = new Map<string, string>();
  for (const row of statement.rows) {
    while (stack.length > 0 && stack[stack.length - 1].level >= row.level) stack.pop();
    stack.push({ level: row.level, label: row.label.toLowerCase() });
    rowPaths.set(row.id, stack.map((s) => s.label).join(" > "));
  }

  const belongsToScope = (row: StatementRow): boolean => {
    const path = rowPaths.get(row.id) ?? row.label.toLowerCase();
    if (parsed.scope === "revenue") return path.includes("income") || path.includes("revenue");
    if (parsed.scope === "operating_expenses") {
      return (path.includes("expenses") || path.includes("other expenses") || path.includes("employee")) && !path.includes("tax expense");
    }
    return path.includes("expenses") && !path.includes("tax expense");
  };

  const leafAccounts = statement.rows.filter((r) => r.kind === "account" && belongsToScope(r));
  const candidateRows =
    leafAccounts.length > 0
      ? leafAccounts
      : statement.rows.filter((r) => r.kind === "line" && belongsToScope(r));

  const rawDrivers = candidateRows
    .map((row) => {
      const priorCell = row.cells[priorColIdx];
      const currCell = row.cells[targetColIdx];
      if (!currCell || currCell.amount === null) return null;
      const priorAmount = Number(priorCell?.amount ?? 0);
      const currentAmount = Number(currCell.amount ?? 0);
      const priorMinor = priorCell?.amountMinor ?? Math.round(priorAmount * 100);
      const currentMinor = currCell.amountMinor ?? Math.round(currentAmount * 100);
      const deltaMinor = currentMinor - priorMinor;
      return {
        row,
        priorAmount,
        currentAmount,
        deltaAmount: Number((deltaMinor / 100).toFixed(2)),
        deltaMinor,
        cellKey: currCell.cellKey,
        drillUrl: `/api/finance/statements/drill?cellKey=${encodeURIComponent(currCell.cellKey)}`,
      };
    })
    .filter((d): d is NonNullable<typeof d> => Boolean(d) && d!.deltaMinor !== 0);

  rawDrivers.sort((a, b) => {
    if (parsed.direction === "rise") return b.deltaMinor - a.deltaMinor;
    if (parsed.direction === "drop") return a.deltaMinor - b.deltaMinor;
    return Math.abs(b.deltaMinor) - Math.abs(a.deltaMinor);
  });

  const filteredDrivers =
    parsed.direction === "rise"
      ? rawDrivers.filter((d) => d.deltaMinor > 0)
      : parsed.direction === "drop"
        ? rawDrivers.filter((d) => d.deltaMinor < 0)
        : rawDrivers;
  const topDrivers = (filteredDrivers.length > 0 ? filteredDrivers : rawDrivers).slice(0, 6);
  const statementUrl = `/finance/accounting/statements/pl?from=${prior.from}&to=${target.to}&columns=month`;

  if (topDrivers.length === 0) {
    return {
      matched: true,
      statement: "pl",
      period: target,
      answer: `No posted monthly P&L variance drivers were found between ${prior.from.slice(0, 7)} and ${target.from.slice(0, 7)}.`,
      citations: [],
      drivers: [],
      ledgerRevision: statement.stamp.ledgerRevision,
      source: statement.stamp.source,
      validations: statement.validations,
    };
  }

  const citations: StatementCitation[] = topDrivers.map((d, i) => ({
    index: i + 1,
    statement: "pl",
    statementLabel: "Profit & Loss",
    rowId: d.row.id,
    rowLabel: d.row.label,
    ...(d.row.accountCode ? { accountCode: d.row.accountCode } : {}),
    amountMinor: d.deltaMinor,
    amount: d.deltaAmount,
    formattedAmount: formatInr(d.currentAmount),
    cellKey: d.cellKey,
    drillUrl: d.drillUrl,
    statementUrl,
    period: target,
  }));

  const drivers = topDrivers.map((d) => ({
    rowId: d.row.id,
    label: d.row.label,
    ...(d.row.accountId ? { accountId: d.row.accountId } : {}),
    ...(d.row.accountCode ? { accountCode: d.row.accountCode } : {}),
    priorAmount: d.priorAmount,
    currentAmount: d.currentAmount,
    deltaAmount: d.deltaAmount,
    deltaMinor: d.deltaMinor,
    cellKey: d.cellKey,
    drillUrl: d.drillUrl,
  }));

  const lines = topDrivers.map((d, i) => {
    const sign = d.deltaAmount >= 0 ? "+" : "";
    return `- **${d.row.label}**: ${sign}${formatInr(d.deltaAmount)} (prior ${formatInr(d.priorAmount)} -> current ${formatInr(d.currentAmount)}) [${i + 1}]`;
  });
  const totalDeltaAmount = topDrivers.reduce((s, d) => s + d.deltaAmount, 0);
  const footer = citations
    .map((c) => `[${c.index}] ${c.rowLabel} (${target.from}..${target.to}) · Drill: ${c.drillUrl}`)
    .join("\n");

  const answer =
    `Per the monthly **Profit & Loss** comparison (${prior.from.slice(0, 7)} -> ${target.from.slice(0, 7)}), net change across top ${topDrivers.length} driver(s) is **${formatInr(totalDeltaAmount)}**:\n\n` +
    `${lines.join("\n")}\n\n` +
    `Sources:\n${footer}`;

  return {
    matched: true,
    statement: "pl",
    period: target,
    answer,
    citations,
    drivers,
    ledgerRevision: statement.stamp.ledgerRevision,
    source: statement.stamp.source,
    validations: statement.validations,
  };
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
  if (parsed.mode === "variance") {
    return answerVarianceQuestion(tenantId, question, parsed, options);
  }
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

