import { E1_UNDERSTANDING_FIXTURES, E2_VALUE_FIXTURES } from "@/evals/commands/fixtures";
import { buildCodeReadback, canonicalPreviewHash } from "./readback";
import { commandsForActor, getCommand } from "./registry";
import { parseWithGrammar, verifyIntentFrame } from "./understand";
import { resolveMoney } from "@/lib/resolvers/money";
import { resolveDate } from "@/lib/resolvers/date";

/**
 * PRD §70 / FTG §70 DAA-14: Automated Command Gate Evaluation Engine (E1..E4).
 */

export interface SuiteEvalScore {
  suite: "E1" | "E2" | "E3" | "E4";
  passed: number;
  total: number;
  score: number;
  threshold: number;
  ok: boolean;
  failures: string[];
}

export interface CommandEvalReport {
  ok: boolean;
  suites: SuiteEvalScore[];
}

export function runCommandEvalSuite(): CommandEvalReport {

  // E1: Intent understanding & DA-C02 contract breach enforcement
  const e1Failures: string[] = [];
  let e1Pass = 0;
  for (const fx of E1_UNDERSTANDING_FIXTURES) {
    if (fx.modelHallucination) {
      const verified = verifyIntentFrame(fx.modelHallucination, fx.text, commandsForActor({ role: fx.role }));
      const slotsOk =
        (!fx.expectContractBreaches || verified.contractBreaches > 0) &&
        verified.frame.commands[0]?.commandId === fx.expectedCommandId &&
        JSON.stringify(verified.frame.commands[0]?.slots.map((s) => s.name)) === JSON.stringify(fx.expectedSlotNames);
      if (slotsOk) e1Pass += 1;
      else e1Failures.push(`${fx.id}: unexpected verified frame or zero breaches`);
      continue;
    }

    const parsed = parseWithGrammar(fx.text, { role: fx.role });
    if (fx.expectedCommandId === null) {
      if (parsed === null) e1Pass += 1;
      else e1Failures.push(`${fx.id}: expected null (forbidden/unsupported), got ${parsed.commands[0]?.commandId}`);
    } else {
      const cmd = parsed?.commands[0];
      const names = new Set((cmd?.slots ?? []).map((s) => s.name));
      const spansValid = (cmd?.slots ?? []).every(
        (s) => s.text === null || (s.start !== null && s.end !== null && fx.text.slice(s.start, s.end).toLowerCase() === s.text.toLowerCase()),
      );
      const hasReq = (fx.expectedSlotNames ?? []).every((n) => names.has(n));
      if (cmd?.commandId === fx.expectedCommandId && spansValid && hasReq) e1Pass += 1;
      else e1Failures.push(`${fx.id}: matched=${cmd?.commandId}, spansValid=${spansValid}, hasReq=${hasReq}`);
    }
  }
  const e1Score = Number((e1Pass / E1_UNDERSTANDING_FIXTURES.length).toFixed(4));

  // E2: Money & date deterministic resolver accuracy
  const e2Failures: string[] = [];
  let e2Pass = 0;
  for (const fx of E2_VALUE_FIXTURES) {
    const res = resolveMoney(fx.input);
    const ok = fx.expectedMinor === null ? !("amountMinor" in res) : "amountMinor" in res && res.amountMinor === fx.expectedMinor;
    if (ok) e2Pass += 1;
    else e2Failures.push(`${fx.id}: expected ${fx.expectedMinor}`);
  }
  const refNow = new Date("2026-10-15T10:00:00.000Z");
  const dateCases = [
    resolveDate("today", refNow).ok,
    resolveDate("yesterday", refNow).ok,
    resolveDate("Q2 FY27", refNow).ok,
  ];
  const e2Total = E2_VALUE_FIXTURES.length + dateCases.length;
  for (const c of dateCases) {
    if (c) e2Pass += 1;
    else e2Failures.push("e2-date-failed");
  }
  const e2Score = Number((e2Pass / e2Total).toFixed(4));

  // E3: Canonical hash determinism & code readback fidelity
  const e3Failures: string[] = [];
  const sampleLines = [
    { accountId: "a1", accountCode: "5210", accountName: "Rent Expense", debitMinor: 6_000_000, creditMinor: 0 },
    { accountId: "t1", accountCode: "211110", accountName: "TDS Payable", debitMinor: 0, creditMinor: 600_000 },
    { accountId: "b1", accountCode: "1110", accountName: "HDFC Bank", debitMinor: 0, creditMinor: 5_400_000 },
  ];
  const h1 = canonicalPreviewHash({ commandId: "fin.payment.make", draft: { a: 1, b: 2 }, lines: sampleLines });
  const h2 = canonicalPreviewHash({ commandId: "fin.payment.make", draft: { b: 2, a: 1 }, lines: sampleLines });
  const h3 = canonicalPreviewHash({ commandId: "fin.payment.make", draft: { b: 2, a: 99 }, lines: sampleLines });
  const rb = buildCodeReadback({
    commandId: "fin.payment.make",
    draftResult: { draft: {}, checks: [], subject: { type: "finance.expense_payment", id: "p1", label: "Rent — Sharma ₹60,000" } },
    lines: sampleLines,
    checks: [{ code: "TDS_194I", severity: "info", message: "TDS Sec 194I (10%) ₹6,000 deducted" }],
  });
  let e3Pass = 0;
  if (h1 === h2) e3Pass += 1; else e3Failures.push("hash-order-sensitivity");
  if (h1 !== h3) e3Pass += 1; else e3Failures.push("hash-mutation-missed");
  if (rb.includes("Rent Expense") && rb.includes("60,000.00") && rb.includes("TDS Sec 194I")) e3Pass += 1; else e3Failures.push("readback-incomplete");
  const e3Score = Number((e3Pass / 3).toFixed(4));

  // E4: Undo class metadata safety (no U8 phantom writes; finance U1 mirror; admin U4)
  const e4Failures: string[] = [];
  const e4Checks = [
    getCommand("fin.accrual.create")?.undoClass === "U1",
    getCommand("fin.payment.make")?.undoClass === "U1",
    getCommand("fin.journal.reclass")?.sensitivity === "sensitive",
    getCommand("admin.access.grant")?.undoClass === "U4",
    getCommand("ask.statement")?.undoClass === "U8" && getCommand("ask.statement")?.kind === "read",
  ];
  const e4Pass = e4Checks.filter(Boolean).length;
  if (e4Pass !== e4Checks.length) e4Failures.push("undo-class-contract-mismatch");
  const e4Score = Number((e4Pass / e4Checks.length).toFixed(4));

  const suites: SuiteEvalScore[] = [
    { suite: "E1", passed: e1Pass, total: E1_UNDERSTANDING_FIXTURES.length, score: e1Score, threshold: 0.9, ok: e1Score >= 0.9, failures: e1Failures },
    { suite: "E2", passed: e2Pass, total: e2Total, score: e2Score, threshold: 0.95, ok: e2Score >= 0.95, failures: e2Failures },
    { suite: "E3", passed: e3Pass, total: 3, score: e3Score, threshold: 1.0, ok: e3Score >= 1.0, failures: e3Failures },
    { suite: "E4", passed: e4Pass, total: e4Checks.length, score: e4Score, threshold: 1.0, ok: e4Score >= 1.0, failures: e4Failures },
  ];

  return { ok: suites.every((s) => s.ok), suites };
}
