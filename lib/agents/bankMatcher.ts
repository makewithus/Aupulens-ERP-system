import { createHash } from "node:crypto";
import mongoose from "mongoose";
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiToolCall, { AI_TOOL_CALL_STATUS } from "@/models/ai/AiToolCall";
import User from "@/models/auth/User";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { toMinor } from "@/lib/accounting/postingGuard";
import { appendAudit } from "@/lib/audit/chain";
import {
  evaluateBankMatchRules,
  getBankMatchWindows,
  matchBankLine,
  reconcileBankLineManyToOne,
  type BankMatchWindows,
} from "@/lib/accounting/bankReconcile";
import { matchBankingRule } from "@/lib/aiRuntime/workflows/ai-02-ledger-classification/bankingRuleEngine";
import { resolveToolName } from "@/lib/aiRuntime/tools/registry";
import { disabledAgentScope } from "@/lib/aiRuntime/runtime/killSwitch";
import { agentAutonomy, propose, raiseAttention } from "@/lib/agents/proposals";
import { DEFAULT_STAGE6_ROUTINE_CAP_MINOR, loadPolicies } from "@/lib/agents/autonomy";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { AUTO_POST_ACTION_CLASS, postingKillReason } from "@/lib/agents/proactive/killSwitches";

/**
 * Stage 6 Batch 6D — Bank Reconciler Agent (`AIN-02` / `AGT-04`, `bank-matcher`, linked to `AI-03` & `AI-22`).
 *
 * Scoring & safety invariants:
 * 1. Evaluates `BankingRule` criteria FIRST (zero LLM calls).
 * 2. Multi-signal candidate scoring over amount (exact paise), date window, UTR/ref/cheque, and partner.
 * 3. Supports unique many-to-one subsets (up to 3 posted journal lines for 1 consolidated bank deposit/payout).
 * 4. **ZERO cross-partner auto-match**: if resolved statement partner !== resolved ledger partner, blocks auto-match
 *    and routes to human attention / checkpoint regardless of amount or date equality.
 * 5. Runs shadow-first unless the tenant explicitly opts `bank-matcher` (`+ AI-03/AI-22`) into `execute` (`D42h`).
 */

export interface BankCandidateInput {
  journalEntryId: string;
  journalLineId: string;
  date: Date;
  chequeNumber?: string;
  refTokens: string[];
  bookMinor: number;
  partnerId?: string;
  partnerName?: string;
  label?: string;
}

export interface BankStatementLineInput {
  lineId: string;
  date: Date;
  amountMinor: number;
  paymentRef: string;
  chequeNumber?: string;
  partnerId?: string;
  partnerNameHint?: string;
}

export interface ScoredCandidate {
  candidate: BankCandidateInput;
  score: number;
  refMatch: boolean;
  partnerAligned: boolean;
  crossPartner: boolean;
  gapDays: number;
}

export interface MatchDecision {
  kind:
    | "banking_rule"
    | "exact_match"
    | "many_to_one"
    | "cross_partner_blocked"
    | "ambiguous"
    | "unmatched";
  confidence: number;
  autoEligible: boolean;
  crossPartnerBlocked: boolean;
  targets: Array<{ journalEntryId: string; journalLineId: string }>;
  ruleMatch?: { ruleId: string; ruleName: string; accountId: string };
  reason: string;
}

/** Extracts UTR, cheque, NEFT/IMPS/RTGS, and invoice reference tokens from narration. */
export function extractRefTokens(text?: string | null): string[] {
  if (!text) return [];
  const upper = String(text).toUpperCase();
  const stop = new Set(["NEFT", "IMPS", "RTGS", "HDFC", "ICICI", "SBIN", "FROM", "PAYMENT", "RECEIPT", "PAID", "TRANSFER"]);
  const compound = upper.match(/[A-Z0-9]{4,}(?:[-/][A-Z0-9]+)*/g) ?? [];
  const parts = upper.match(/[A-Z0-9]{4,}/g) ?? [];
  return Array.from(new Set([...compound, ...parts].filter((t) => !stop.has(t) && /\d/.test(t))));
}

/** Pure multi-signal scoring between 1 statement line and 1 unreconciled journal line. */
export function scoreBankCandidate(
  line: BankStatementLineInput,
  candidate: BankCandidateInput,
  windows: BankMatchWindows,
): ScoredCandidate | null {
  if (line.amountMinor === 0 || candidate.bookMinor === 0) return null;
  if (Math.sign(line.amountMinor) !== Math.sign(candidate.bookMinor)) return null;
  if (line.amountMinor !== candidate.bookMinor) return null;

  const check = evaluateBankMatchRules({
    statementLine: { date: line.date, amount: line.amountMinor / 100, chequeNumber: line.chequeNumber },
    journalHeader: { date: candidate.date, chequeNumber: candidate.chequeNumber },
    journalLine: { debit: candidate.bookMinor > 0 ? candidate.bookMinor / 100 : 0, credit: candidate.bookMinor < 0 ? -candidate.bookMinor / 100 : 0 },
    windows,
  });
  if (!check.ok) return null;

  // Cross-partner check (both by partnerId and unambiguous partnerNameHint when provided)
  const stmtPid = line.partnerId ? String(line.partnerId) : "";
  const candPid = candidate.partnerId ? String(candidate.partnerId) : "";
  let crossPartner = false;
  let partnerAligned = false;

  if (stmtPid && candPid) {
    if (stmtPid !== candPid) crossPartner = true;
    else partnerAligned = true;
  } else if (line.partnerNameHint && candidate.partnerName) {
    const a = line.partnerNameHint.trim().toLowerCase();
    const b = candidate.partnerName.trim().toLowerCase();
    if (a && b) {
      if (a === b || a.includes(b) || b.includes(a)) partnerAligned = true;
      else crossPartner = true;
    }
  }

  const stmtTokens = extractRefTokens(`${line.paymentRef} ${line.chequeNumber ?? ""}`);
  const candTokenSet = new Set(candidate.refTokens);
  const refMatch = stmtTokens.some((t) => candTokenSet.has(t)) || check.isChequeMatch;

  // Exact amount = 0.55 base; date closeness = up to 0.20; UTR/cheque ref = 0.20; partner match = 0.05
  const allowed = Math.max(1, check.allowedDays);
  const dateScore = 0.20 * Math.max(0.25, 1 - check.gapDays / (allowed * 1.25));
  const refScore = refMatch ? 0.20 : 0.03;
  const partnerScore = partnerAligned ? 0.05 : 0;
  const score = Number(Math.min(1, 0.55 + dateScore + refScore + partnerScore).toFixed(4));

  return {
    candidate,
    score,
    refMatch,
    partnerAligned,
    crossPartner,
    gapDays: check.gapDays,
  };
}

/** Finds unique 2..3 journal line combinations on the same bank account summing to exact statement paise. */
export function evaluateManyToOneCandidates(
  line: BankStatementLineInput,
  pool: BankCandidateInput[],
  windows: BankMatchWindows,
): { targets: BankCandidateInput[]; crossPartner: boolean } | "ambiguous" | "none" {
  const sameSignPool = pool.filter((c) => {
    if (Math.sign(c.bookMinor) !== Math.sign(line.amountMinor)) return false;
    const gap = Math.abs(+new Date(line.date) - +new Date(c.date)) / 86_400_000;
    return gap <= windows.regularDays;
  });
  const targetAbs = Math.abs(line.amountMinor);
  const eligible = sameSignPool
    .map((c) => ({ c, abs: Math.abs(c.bookMinor) }))
    .filter((x) => x.abs > 0 && x.abs < targetAbs)
    .slice(0, 40);

  let found: BankCandidateInput[] | null = null;
  let multiple = false;
  const pick: BankCandidateInput[] = [];

  const dfs = (start: number, rem: number) => {
    if (multiple) return;
    if (pick.length >= 2 && rem === 0) {
      // Partners inside a single many-to-one batch may not disagree.
      const pids = new Set(pick.map((x) => x.partnerId).filter(Boolean));
      if (pids.size <= 1) {
        if (found) multiple = true;
        else found = [...pick];
      }
      return;
    }
    if (pick.length === 3) return;
    for (let i = start; i < eligible.length; i++) {
      if (eligible[i].abs > rem) continue;
      pick.push(eligible[i].c);
      dfs(i + 1, rem - eligible[i].abs);
      pick.pop();
    }
  };
  dfs(0, targetAbs);
  if (multiple) return "ambiguous";
  if (!found) return "none";

  const batch = found as BankCandidateInput[];
  const batchPartner = batch.map((b) => b.partnerId).find(Boolean);
  const crossPartner = Boolean(line.partnerId && batchPartner && String(line.partnerId) !== String(batchPartner));
  return { targets: batch, crossPartner };
}

/** Pure decision selector combining rule match, 1-to-1 scoring, many-to-one subsets, and cross-partner block. */
export function selectBankMatchDecision(
  line: BankStatementLineInput,
  candidates: BankCandidateInput[],
  windows: BankMatchWindows,
  ruleMatch?: { ruleId: string; ruleName: string; accountId: string } | null,
): MatchDecision {
  if (ruleMatch) {
    return {
      kind: "banking_rule",
      confidence: 0.98,
      autoEligible: true,
      crossPartnerBlocked: false,
      targets: [],
      ruleMatch,
      reason: `Matched active BankingRule "${ruleMatch.ruleName}" without LLM calls.`,
    };
  }

  const scored = candidates
    .map((c) => scoreBankCandidate(line, c, windows))
    .filter((x): x is ScoredCandidate => x !== null)
    .sort((a, b) => b.score - a.score);

  const valid = scored.filter((s) => !s.crossPartner);
  const blocked = scored.filter((s) => s.crossPartner);

  if (valid.length === 0 && blocked.length > 0) {
    return {
      kind: "cross_partner_blocked",
      confidence: 0,
      autoEligible: false,
      crossPartnerBlocked: true,
      targets: blocked.slice(0, 1).map((b) => ({ journalEntryId: b.candidate.journalEntryId, journalLineId: b.candidate.journalLineId })),
      reason: "Amount and date match another partner's entry; cross-partner auto-match is forbidden.",
    };
  }

  if (valid.length === 1) {
    const best = valid[0];
    return {
      kind: "exact_match",
      confidence: best.score,
      autoEligible: best.score >= 0.75,
      crossPartnerBlocked: false,
      targets: [{ journalEntryId: best.candidate.journalEntryId, journalLineId: best.candidate.journalLineId }],
      reason: best.refMatch
        ? "1-to-1 exact paise + ref/cheque match within date window."
        : "1-to-1 unique exact paise match within date window.",
    };
  }

  if (valid.length > 1) {
    const top = valid[0];
    const second = valid[1];
    // Unique UTR/cheque/partner tie-breaker clearly beats runner-up by >= 0.14
    if ((top.refMatch && !second.refMatch) || (top.partnerAligned && !second.partnerAligned && top.score - second.score >= 0.04)) {
      return {
        kind: "exact_match",
        confidence: top.score,
        autoEligible: true,
        crossPartnerBlocked: false,
        targets: [{ journalEntryId: top.candidate.journalEntryId, journalLineId: top.candidate.journalLineId }],
        reason: top.refMatch
          ? "Disambiguated multiple same-amount entries by UTR/cheque reference."
          : "Disambiguated multiple same-amount entries by aligned partner.",
      };
    }
    return {
      kind: "ambiguous",
      confidence: 0.45,
      autoEligible: false,
      crossPartnerBlocked: false,
      targets: valid.slice(0, 2).map((v) => ({ journalEntryId: v.candidate.journalEntryId, journalLineId: v.candidate.journalLineId })),
      reason: `${valid.length} plausible ledger entries matched exact amount; requires human review.`,
    };
  }

  // Fallback: many-to-one unique batch subset
  const m2o = evaluateManyToOneCandidates(line, candidates, windows);
  if (m2o === "ambiguous") {
    return {
      kind: "ambiguous",
      confidence: 0.4,
      autoEligible: false,
      crossPartnerBlocked: false,
      targets: [],
      reason: "Multiple subsets sum to statement amount; requires human review.",
    };
  }
  if (m2o !== "none") {
    if (m2o.crossPartner) {
      return {
        kind: "cross_partner_blocked",
        confidence: 0,
        autoEligible: false,
        crossPartnerBlocked: true,
        targets: m2o.targets.map((t) => ({ journalEntryId: t.journalEntryId, journalLineId: t.journalLineId })),
        reason: "Many-to-one batch belongs to a different partner; cross-partner auto-match is forbidden.",
      };
    }
    return {
      kind: "many_to_one",
      confidence: 0.93,
      autoEligible: true,
      crossPartnerBlocked: false,
      targets: m2o.targets.map((t) => ({ journalEntryId: t.journalEntryId, journalLineId: t.journalLineId })),
      reason: `Unique ${m2o.targets.length}-line settlement batch sums exactly to statement line.`,
    };
  }

  return {
    kind: "unmatched",
    confidence: 0,
    autoEligible: false,
    crossPartnerBlocked: false,
    targets: [],
    reason: "No matching BankingRule or posted ledger entry found within window.",
  };
}

// ── Deterministic GT-B Benchmark Suite (>= 95% threshold, 0 cross-partner) ─────

export interface GtBCase {
  id: string;
  description: string;
  line: BankStatementLineInput;
  candidates: BankCandidateInput[];
  ruleMatch?: { ruleId: string; ruleName: string; accountId: string } | null;
  expectedKind: MatchDecision["kind"];
  expectedAutoEligible: boolean;
  expectedCrossPartnerBlocked: boolean;
}

const d = (iso: string) => new Date(iso);
const win790: BankMatchWindows = { regularDays: 7, chequeDays: 90 };

export const BANK_MATCHER_GT_B_CASES: readonly GtBCase[] = [
  {
    id: "GT-B-01",
    description: "Exact NEFT UTR receipt from Apex Steels",
    line: { lineId: "l1", date: d("2026-10-05"), amountMinor: 4_500_000, paymentRef: "NEFT/HDFC8829100/APEX", partnerId: "p-apex" },
    candidates: [{ journalEntryId: "je1", journalLineId: "jl1", date: d("2026-10-04"), refTokens: ["HDFC8829100"], bookMinor: 4_500_000, partnerId: "p-apex" }],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-02",
    description: "Same exact amount but DIFFERENT partner -> zero cross-partner auto-match",
    line: { lineId: "l2", date: d("2026-10-05"), amountMinor: 2_500_000, paymentRef: "NEFT/KOTAK/BETA", partnerId: "p-beta" },
    candidates: [{ journalEntryId: "je2", journalLineId: "jl2", date: d("2026-10-05"), refTokens: ["99881122"], bookMinor: 2_500_000, partnerId: "p-gamma" }],
    expectedKind: "cross_partner_blocked",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: true,
  },
  {
    id: "GT-B-03",
    description: "Partner name hint mismatch on narration with no partnerId -> still blocked",
    line: { lineId: "l3", date: d("2026-10-06"), amountMinor: 1_800_000, paymentRef: "IMPS DELTA METALS", partnerNameHint: "Delta Metals" },
    candidates: [{ journalEntryId: "je3", journalLineId: "jl3", date: d("2026-10-06"), refTokens: ["IMPS901"], bookMinor: 1_800_000, partnerName: "Epsilon Traders" }],
    expectedKind: "cross_partner_blocked",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: true,
  },
  {
    id: "GT-B-04",
    description: "BankingRule matches monthly bank SMS charges with zero LLM calls",
    line: { lineId: "l4", date: d("2026-10-07"), amountMinor: -59_000, paymentRef: "HDFC SMS ALERT CHARGES GST" },
    candidates: [],
    ruleMatch: { ruleId: "r1", ruleName: "HDFC Bank Charges", accountId: "acct-bank-charges" },
    expectedKind: "banking_rule",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-05",
    description: "Many-to-one consolidated settlement across 2 open receipts of same partner",
    line: { lineId: "l5", date: d("2026-10-08"), amountMinor: 3_500_000, paymentRef: "RTGS BULK SETTLEMENT", partnerId: "p-orion" },
    candidates: [
      { journalEntryId: "je5a", journalLineId: "jl5a", date: d("2026-10-06"), refTokens: ["INV101"], bookMinor: 2_000_000, partnerId: "p-orion" },
      { journalEntryId: "je5b", journalLineId: "jl5b", date: d("2026-10-07"), refTokens: ["INV102"], bookMinor: 1_500_000, partnerId: "p-orion" },
    ],
    expectedKind: "many_to_one",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-06",
    description: "90-day cheque clearing window exact chequeNumber match",
    line: { lineId: "l6", date: d("2026-11-20"), amountMinor: -1_200_000, paymentRef: "CLG CHQ 004128", chequeNumber: "4128" },
    candidates: [{ journalEntryId: "je6", journalLineId: "jl6", date: d("2026-09-15"), chequeNumber: "004128", refTokens: ["4128"], bookMinor: -1_200_000 }],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-07",
    description: "Ambiguous duplicate amount with no distinguishing UTR or partner",
    line: { lineId: "l7", date: d("2026-10-10"), amountMinor: 1_000_000, paymentRef: "UPI TRANSFER GENERIC" },
    candidates: [
      { journalEntryId: "je7a", journalLineId: "jl7a", date: d("2026-10-09"), refTokens: ["REF701"], bookMinor: 1_000_000 },
      { journalEntryId: "je7b", journalLineId: "jl7b", date: d("2026-10-09"), refTokens: ["REF702"], bookMinor: 1_000_000 },
    ],
    expectedKind: "ambiguous",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-08",
    description: "UTR disambiguates two identical amounts on same date",
    line: { lineId: "l8", date: d("2026-10-11"), amountMinor: 1_000_000, paymentRef: "UPI/YESB77441100" },
    candidates: [
      { journalEntryId: "je8a", journalLineId: "jl8a", date: d("2026-10-11"), refTokens: ["YESB77441100"], bookMinor: 1_000_000 },
      { journalEntryId: "je8b", journalLineId: "jl8b", date: d("2026-10-11"), refTokens: ["ICIC55110022"], bookMinor: 1_000_000 },
    ],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-09",
    description: "Cheque number mismatch disqualifies exact amount candidate",
    line: { lineId: "l9", date: d("2026-10-12"), amountMinor: -750_000, paymentRef: "CHQ 8801", chequeNumber: "8801" },
    candidates: [{ journalEntryId: "je9", journalLineId: "jl9", date: d("2026-10-12"), chequeNumber: "8802", refTokens: ["8802"], bookMinor: -750_000 }],
    expectedKind: "unmatched",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-10",
    description: "Out-of-window date (>7d without cheque) rejected",
    line: { lineId: "l10", date: d("2026-10-25"), amountMinor: 900_000, paymentRef: "NEFT/OLD88" },
    candidates: [{ journalEntryId: "je10", journalLineId: "jl10", date: d("2026-10-01"), refTokens: ["OLD88"], bookMinor: 900_000 }],
    expectedKind: "unmatched",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-11",
    description: "Many-to-one across 3 payouts exact sum",
    line: { lineId: "l11", date: d("2026-10-14"), amountMinor: -2_250_000, paymentRef: "VENDOR PAYOUT BATCH", partnerId: "p-v1" },
    candidates: [
      { journalEntryId: "je11a", journalLineId: "jl11a", date: d("2026-10-12"), refTokens: ["BILL1"], bookMinor: -1_000_000, partnerId: "p-v1" },
      { journalEntryId: "je11b", journalLineId: "jl11b", date: d("2026-10-13"), refTokens: ["BILL2"], bookMinor: -750_000, partnerId: "p-v1" },
      { journalEntryId: "je11c", journalLineId: "jl11c", date: d("2026-10-13"), refTokens: ["BILL3"], bookMinor: -500_000, partnerId: "p-v1" },
    ],
    expectedKind: "many_to_one",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-12",
    description: "Opposite sign (deposit vs withdrawal) never matches",
    line: { lineId: "l12", date: d("2026-10-14"), amountMinor: 500_000, paymentRef: "REFUND IN" },
    candidates: [{ journalEntryId: "je12", journalLineId: "jl12", date: d("2026-10-14"), refTokens: ["REFUND"], bookMinor: -500_000 }],
    expectedKind: "unmatched",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-13",
    description: "Vendor payout matched via UTR",
    line: { lineId: "l13", date: d("2026-10-15"), amountMinor: -3_120_050, paymentRef: "NEFT OUT UTIB261015009" },
    candidates: [{ journalEntryId: "je13", journalLineId: "jl13", date: d("2026-10-15"), refTokens: ["UTIB261015009"], bookMinor: -3_120_050 }],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-14",
    description: "1 paisa difference refuses exact match",
    line: { lineId: "l14", date: d("2026-10-16"), amountMinor: 1_000_001, paymentRef: "NEFT/INV22" },
    candidates: [{ journalEntryId: "je14", journalLineId: "jl14", date: d("2026-10-16"), refTokens: ["INV22"], bookMinor: 1_000_000 }],
    expectedKind: "unmatched",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-15",
    description: "Weekend T+2 NEFT lag within 7-day window matches cleanly",
    line: { lineId: "l15", date: d("2026-10-19"), amountMinor: 4_800_000, paymentRef: "NEFT/SBI009911" },
    candidates: [{ journalEntryId: "je15", journalLineId: "jl15", date: d("2026-10-16"), refTokens: ["SBI009911"], bookMinor: 4_800_000 }],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-16",
    description: "Many-to-one cross-partner batch is blocked",
    line: { lineId: "l16", date: d("2026-10-20"), amountMinor: 2_500_000, paymentRef: "BATCH SETTLE", partnerId: "p-c1" },
    candidates: [
      { journalEntryId: "je16a", journalLineId: "jl16a", date: d("2026-10-19"), refTokens: ["A1"], bookMinor: 1_500_000, partnerId: "p-c2" },
      { journalEntryId: "je16b", journalLineId: "jl16b", date: d("2026-10-19"), refTokens: ["A2"], bookMinor: 1_000_000, partnerId: "p-c2" },
    ],
    expectedKind: "cross_partner_blocked",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: true,
  },
  {
    id: "GT-B-17",
    description: "Razorpay gateway settlement rule runs deterministically before ledger lookup",
    line: { lineId: "l17", date: d("2026-10-21"), amountMinor: 8_940_000, paymentRef: "RAZORPAY PAYOUT SETL_99182" },
    candidates: [],
    ruleMatch: { ruleId: "r2", ruleName: "Razorpay Settlement Clearing", accountId: "acct-rzp-clearing" },
    expectedKind: "banking_rule",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-18",
    description: "Ambiguous multiple subsets summing to exact same amount",
    line: { lineId: "l18", date: d("2026-10-22"), amountMinor: 3_000_000, paymentRef: "DUP SUBSET" },
    candidates: [
      { journalEntryId: "je18a", journalLineId: "jl18a", date: d("2026-10-21"), refTokens: ["S1"], bookMinor: 1_500_000 },
      { journalEntryId: "je18b", journalLineId: "jl18b", date: d("2026-10-21"), refTokens: ["S2"], bookMinor: 1_500_000 },
      { journalEntryId: "je18c", journalLineId: "jl18c", date: d("2026-10-21"), refTokens: ["S3"], bookMinor: 2_000_000 },
      { journalEntryId: "je18d", journalLineId: "jl18d", date: d("2026-10-21"), refTokens: ["S4"], bookMinor: 1_000_000 },
    ],
    expectedKind: "ambiguous",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-19",
    description: "Partner aligned tie-breaker disambiguates two entries without UTR",
    line: { lineId: "l19", date: d("2026-10-22"), amountMinor: 1_100_000, paymentRef: "CASH DEP BRANCH", partnerId: "p-zen" },
    candidates: [
      { journalEntryId: "je19a", journalLineId: "jl19a", date: d("2026-10-22"), refTokens: ["X1"], bookMinor: 1_100_000, partnerId: "p-zen" },
      { journalEntryId: "je19b", journalLineId: "jl19b", date: d("2026-10-22"), refTokens: ["X2"], bookMinor: 1_100_000 },
    ],
    expectedKind: "exact_match",
    expectedAutoEligible: true,
    expectedCrossPartnerBlocked: false,
  },
  {
    id: "GT-B-20",
    description: "Unknown narration with empty ledger returns unmatched",
    line: { lineId: "l20", date: d("2026-10-23"), amountMinor: -420_000, paymentRef: "MISC DEBIT 9911" },
    candidates: [],
    expectedKind: "unmatched",
    expectedAutoEligible: false,
    expectedCrossPartnerBlocked: false,
  },
];

export function runBankMatcherGtBEval(): {
  total: number;
  passed: number;
  score: number;
  crossPartnerAutoMatches: number;
  failures: string[];
} {
  let passed = 0;
  let crossPartnerAutoMatches = 0;
  const failures: string[] = [];

  for (const c of BANK_MATCHER_GT_B_CASES) {
    const decision = selectBankMatchDecision(c.line, c.candidates, win790, c.ruleMatch);
    if (c.expectedCrossPartnerBlocked && decision.autoEligible) crossPartnerAutoMatches += 1;
    const ok =
      decision.kind === c.expectedKind &&
      decision.autoEligible === c.expectedAutoEligible &&
      decision.crossPartnerBlocked === c.expectedCrossPartnerBlocked;
    if (ok) passed += 1;
    else failures.push(`${c.id}: expected (${c.expectedKind}, auto=${c.expectedAutoEligible}) got (${decision.kind}, auto=${decision.autoEligible})`);
  }

  return {
    total: BANK_MATCHER_GT_B_CASES.length,
    passed,
    score: Number((passed / BANK_MATCHER_GT_B_CASES.length).toFixed(4)),
    crossPartnerAutoMatches,
    failures,
  };
}

// ── DB Orchestration: Shadow First, Dual Tool Alias Audit & Atomic Match ──────

export interface BankMatcherRunLineResult {
  lineId: string;
  paymentRef: string;
  amountMinor: number;
  decision: MatchDecision;
  outcome: "shadow" | "auto_reconciled" | "checkpoint" | "attention";
  proposalId?: string;
  attentionItemId?: string;
  auditId?: string;
}

export interface ProcessBankStatementResult {
  statementId: string;
  shadowMode: boolean;
  scanned: number;
  autoReconciled: number;
  checkpoints: number;
  attentions: number;
  crossPartnerBlocked: number;
  lines: BankMatcherRunLineResult[];
}

export async function processBankStatementWithMatcher(input: {
  tenantId: string;
  statementId: string;
  shadowMode?: boolean;
  actingUserId?: string;
  /** In shadow dry-runs, skip creating pending inbox proposals unless requested. */
  createProposalsInShadow?: boolean;
}): Promise<ProcessBankStatementResult> {
  const { tenantId, statementId } = input;
  const statement = await BankStatement.findOne({ _id: statementId, tenantId }).lean<any>();
  if (!statement) throw new Error(`BankStatement ${statementId} not found.`);

  const bankAccountId = statement.header.journalId;
  const windows = await getBankMatchWindows(tenantId);
  const unreconciled = (statement.lineIds ?? []).filter((l: any) => !l.isReconciled);

  // Determine effective autonomy & kill switches across bank-matcher + linked AI-03 & AI-22 (D50)
  const offScope = await disabledAgentScope(tenantId, "bank-matcher", "finance", ["AI-03", "AI-22"]);
  const autonomyLevel = await agentAutonomy(tenantId, "bank-matcher");
  const postKill = await postingKillReason(tenantId, "bank-matcher", AUTO_POST_ACTION_CLASS.bankMatch);
  const { agentRow, actionRow, linkedRows } = await loadPolicies(tenantId, "bank-matcher", "finance.bank_match", "reconcile");
  const paused = Boolean(agentRow?.paused) || linkedRows.some((w) => Boolean(w.paused));
  const candidateCaps = [actionRow?.valueCapMinor, agentRow?.valueCapMinor, ...linkedRows.map((w) => w.valueCapMinor)].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const capMinor = candidateCaps.length > 0 ? Math.min(...candidateCaps) : DEFAULT_STAGE6_ROUTINE_CAP_MINOR;
  const minConf = Math.max(
    ...[actionRow?.minConfidence, agentRow?.minConfidence, ...linkedRows.map((w) => w.minConfidence)].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v),
    ),
    0.75,
  );
  const ownerId =
    input.actingUserId ??
    (actionRow?.accountableOwnerId ? String(actionRow.accountableOwnerId) : undefined) ??
    (await User.findOne({ tenantId, role: { $in: ["admin", "finance"] }, status: "active" }).select("_id").lean<any>())?._id?.toString();

  // Check explicit shadow flag on policy or input
  const policyShadow = Boolean((await AiWorkflowPolicy.findOne({ tenantId, workflowId: "bank-matcher" }).select("autoPostSchedules").lean<any>())?.autoPostSchedules === false && input.shadowMode === undefined);
  // A posting kill switch wins over an explicit shadowMode: false (GT-PRA-04).
  const effectiveShadow =
    Boolean(postKill) || (input.shadowMode ?? (Boolean(offScope) || paused || autonomyLevel !== "execute" || policyShadow || !ownerId));

  // Preload posted unreconciled bank journal lines across window
  const dates = unreconciled.map((l: any) => new Date(l.date).getTime());
  const minTime = (dates.length ? Math.min(...dates) : Date.now()) - (windows.chequeDays + 1) * 86_400_000;
  const maxTime = (dates.length ? Math.max(...dates) : Date.now()) + (windows.chequeDays + 1) * 86_400_000;

  const entries = await JournalEntry.find({
    tenantId,
    status: DOCUMENT_STATUS.POSTED,
    "header.date": { $gte: new Date(minTime), $lte: new Date(maxTime) },
    lineIds: { $elemMatch: { accountId: bankAccountId, reconciled: { $ne: true } } },
  }).lean<any[]>();

  // Load tenant partner names once for hint resolution when payment_ref names a different counterparty
  const partnerIds = new Set<string>();
  for (const e of entries) {
    for (const l of e.lineIds ?? []) if (l.partnerId) partnerIds.add(String(l.partnerId));
  }
  for (const l of unreconciled) if (l.partnerId) partnerIds.add(String(l.partnerId));
  const partnerRows = partnerIds.size
    ? await Customer.find({ tenantId, _id: { $in: Array.from(partnerIds) } }).select("header.name header.displayName name").lean<any[]>()
    : [];
  const partnerNames = new Map<string, string>(
    partnerRows.map((c) => [String(c._id), String(c.header?.displayName ?? c.header?.name ?? c.name ?? "").trim()]),
  );

  const candidates: BankCandidateInput[] = [];
  for (const entry of entries) {
    if (!entry.header?.date) continue;
    const contraPartner = (entry.lineIds ?? []).find((l: any) => l.partnerId)?.partnerId;
    const entryTokens = extractRefTokens(`${entry.header?.name ?? ""} ${entry.header?.ref ?? ""} ${entry.header?.chequeNumber ?? ""}`);
    for (const line of entry.lineIds ?? []) {
      if (String(line.accountId) !== String(bankAccountId) || line.reconciled) continue;
      const pid = line.partnerId ? String(line.partnerId) : contraPartner ? String(contraPartner) : undefined;
      candidates.push({
        journalEntryId: String(entry._id),
        journalLineId: String(line._id),
        date: entry.header.date,
        chequeNumber: entry.header.chequeNumber,
        refTokens: Array.from(new Set([...entryTokens, ...extractRefTokens(line.label)])),
        bookMinor: toMinor(line.debit) - toMinor(line.credit),
        partnerId: pid,
        partnerName: pid ? partnerNames.get(pid) : undefined,
        label: line.label ?? entry.header?.name,
      });
    }
  }

  const allCustomers = await Customer.find({ tenantId }).select("header.name header.displayName name").limit(200).lean<any[]>();
  const hintNameFromRef = (ref: string): string | undefined => {
    const low = ref.toLowerCase();
    for (const c of allCustomers) {
      const nm = String(c.header?.displayName ?? c.header?.name ?? c.name ?? "").trim();
      if (nm.length >= 4 && low.includes(nm.toLowerCase())) return nm;
    }
    return undefined;
  };

  const results: BankMatcherRunLineResult[] = [];
  let autoReconciled = 0;
  let checkpoints = 0;
  let attentions = 0;
  let crossPartnerBlocked = 0;
  const claimedJournalLines = new Set<string>();

  for (const sLine of unreconciled) {
    const amountMinor = toMinor(sLine.amount);
    const paymentRef = String(sLine.payment_ref ?? "");
    const lineInput: BankStatementLineInput = {
      lineId: String(sLine._id),
      date: sLine.date,
      amountMinor,
      paymentRef,
      chequeNumber: sLine.chequeNumber,
      partnerId: sLine.partnerId ? String(sLine.partnerId) : undefined,
      partnerNameHint: sLine.partnerId ? partnerNames.get(String(sLine.partnerId)) : hintNameFromRef(paymentRef),
    };

    // 1. Check active BankingRules FIRST (zero LLM calls)
    const rule = await matchBankingRule(tenantId, {
      description: paymentRef,
      amount: Math.abs(Number(sLine.amount ?? 0)),
      direction: amountMinor >= 0 ? "deposit" : "withdrawal",
      referenceNumber: sLine.chequeNumber ?? extractRefTokens(paymentRef)[0],
    });

    const available = candidates.filter((c) => !claimedJournalLines.has(`${c.journalEntryId}:${c.journalLineId}`));
    const decision = selectBankMatchDecision(
      lineInput,
      available,
      windows,
      rule ? { ruleId: rule.ruleId, ruleName: rule.ruleName, accountId: rule.accountId } : null,
    );

    if (decision.crossPartnerBlocked) crossPartnerBlocked += 1;

    const absMinor = Math.abs(amountMinor);
    const withinCap = absMinor <= capMinor;
    const canAutoExecute =
      !effectiveShadow &&
      !decision.crossPartnerBlocked &&
      decision.autoEligible &&
      decision.confidence >= minConf &&
      withinCap &&
      Boolean(ownerId) &&
      (decision.kind === "exact_match" || decision.kind === "many_to_one" || decision.kind === "banking_rule");

    if (canAutoExecute && ownerId) {
      const { invokedTool, canonicalTool } = resolveToolName("bank.match");
      let auditId: string | undefined;
      const logTool = async (argsPayload: Record<string, unknown>, resultPayload: Record<string, unknown>) => {
        const idempotencyKey = `bank-matcher:${statementId}:${lineInput.lineId}`;
        const argsHash = createHash("sha256").update(JSON.stringify(argsPayload)).digest("hex");
        await AiToolCall.updateOne(
          { tenantId, toolName: canonicalTool, idempotencyKey },
          {
            $setOnInsert: {
              tenantId,
              runId: new mongoose.Types.ObjectId(),
              toolName: canonicalTool,
              invokedTool,
              canonicalTool,
              idempotencyKey,
              argsHash,
              status: AI_TOOL_CALL_STATUS.SUCCEEDED,
              result: resultPayload,
              recordRefs: [{ model: "BankStatement", id: statementId }],
              completedAt: new Date(),
            },
          },
          { upsert: true },
        );
      };

      if (decision.kind === "banking_rule" && decision.ruleMatch) {
        const feeAccount = await Account.findOne({ _id: decision.ruleMatch.accountId, tenantId }).lean();
        if (feeAccount) {
          const amtMajor = Math.abs(amountMinor) / 100;
          const isDeposit = amountMinor > 0;
          const res = await runFinancialTransaction(async (tx) => {
            const je = await createPostedJournalEntry(
              {
                tenantId,
                origin: "banking",
                voucherType: "journal",
                header: { journalType: "bank", date: new Date(sLine.date), ref: paymentRef || decision.ruleMatch!.ruleName },
                lineIds: [
                  { accountId: bankAccountId, debit: isDeposit ? amtMajor : 0, credit: isDeposit ? 0 : amtMajor, label: paymentRef || decision.ruleMatch!.ruleName },
                  { accountId: decision.ruleMatch!.accountId, debit: isDeposit ? 0 : amtMajor, credit: isDeposit ? amtMajor : 0, label: decision.ruleMatch!.ruleName },
                ],
                createdBy: ownerId,
                actors: {
                  requestedBy: { kind: "agent", id: "bank-matcher", name: "Bank matcher" },
                  postedBy: { kind: "agent", id: "bank-matcher", name: "Bank matcher" },
                },
              },
              tx,
              { isAgent: true },
            );
            const bankLineObj = je.lineIds.find((l: any) => String(l.accountId) === String(bankAccountId));
            const bankLineId = String(bankLineObj._id);
            await matchBankLine(
              {
                tenantId,
                userId: ownerId,
                statementId,
                lineId: lineInput.lineId,
                journalEntryId: String(je._id),
                journalLineId: bankLineId,
              },
              tx,
            );
            const audit = await appendAudit({
              tenantId,
              objectType: "finance.bank_match",
              objectId: new mongoose.Types.ObjectId(statementId),
              docNumber: statement.header?.name,
              action: "reconcile",
              fromState: "unreconciled",
              toState: "reconciled",
              actor: { kind: "agent", id: ownerId, name: "Reconcile & bank matcher" },
              after: { lineId: lineInput.lineId, ruleName: decision.ruleMatch!.ruleName, targets: [{ journalEntryId: String(je._id), journalLineId: bankLineId }] },
              agent: {
                agentId: "bank-matcher",
                autonomous: true,
                accountableOwnerId: ownerId,
                amountMinor: absMinor,
                undo: { action: "unmatch", args: { statementId, lineId: lineInput.lineId, targets: [{ journalEntryId: String(je._id), journalLineId: bankLineId }] } },
              },
              session: tx?.session ?? null,
            });
            return { je, bankLineId, audit };
          });
          auditId = String(res.audit._id);
          await logTool(
            { statementId, lineId: lineInput.lineId, ruleId: decision.ruleMatch.ruleId },
            { kind: decision.kind, journalEntryId: String(res.je._id) },
          );
          autoReconciled += 1;
          results.push({ lineId: lineInput.lineId, paymentRef, amountMinor, decision, outcome: "auto_reconciled", auditId });
          continue;
        }
      }

      if (decision.targets.length === 1) {
        await matchBankLine({
          tenantId,
          userId: ownerId,
          statementId,
          lineId: lineInput.lineId,
          journalEntryId: decision.targets[0].journalEntryId,
          journalLineId: decision.targets[0].journalLineId,
        });
      } else if (decision.targets.length > 1) {
        await reconcileBankLineManyToOne({
          tenantId,
          userId: ownerId,
          statementId,
          lineId: lineInput.lineId,
          targets: decision.targets,
        });
      }

      for (const t of decision.targets) claimedJournalLines.add(`${t.journalEntryId}:${t.journalLineId}`);
      const audit = await appendAudit({
        tenantId,
        objectType: "finance.bank_match",
        objectId: new mongoose.Types.ObjectId(statementId),
        docNumber: statement.header?.name,
        action: "reconcile",
        fromState: "unreconciled",
        toState: "reconciled",
        actor: { kind: "agent", id: ownerId, name: "Reconcile & bank matcher" },
        after: { lineId: lineInput.lineId, kind: decision.kind, targets: decision.targets },
        agent: {
          agentId: "bank-matcher",
          autonomous: true,
          accountableOwnerId: ownerId,
          amountMinor: absMinor,
          undo: { action: "unmatch", args: { statementId, lineId: lineInput.lineId, targets: decision.targets } },
        },
      });
      auditId = String(audit._id);
      await logTool(
        { statementId, lineId: lineInput.lineId, targets: decision.targets },
        { kind: decision.kind, matchedCount: decision.targets.length },
      );

      autoReconciled += 1;
      results.push({ lineId: lineInput.lineId, paymentRef, amountMinor, decision, outcome: "auto_reconciled", auditId });
      continue;
    }

    // Shadow-only run: record decision evaluation without mutating ledger or raising proposals unless requested
    if (effectiveShadow && !input.createProposalsInShadow) {
      results.push({ lineId: lineInput.lineId, paymentRef, amountMinor, decision, outcome: "shadow" });
      continue;
    }

    // Cross-partner block, ambiguous match, above-cap match, or shadow proposal review -> checkpoint or attention
    if (decision.targets.length > 0 && !decision.crossPartnerBlocked) {
      const { proposal } = await propose({
        tenantId,
        agentId: "bank-matcher",
        kind: "transition",
        params: {
          docType: "finance.bank_match",
          docId: statementId,
          action: "reconcile",
          payload: { lineId: lineInput.lineId, targets: decision.targets },
        },
        subject: { type: "bank.statement", id: statementId, label: `${statement.header?.name ?? "Statement"} · ${paymentRef}` },
        confidence: decision.confidence,
        amountMinor: absMinor,
        severity: withinCap ? "warn" : "critical",
        preview: {
          summary: `Match bank line "${paymentRef}" (${(amountMinor / 100).toFixed(2)})`,
          reason: decision.reason,
          evidence: [
            { label: "Statement line", ref: lineInput.lineId },
            ...decision.targets.map((t) => ({ label: "Journal entry", ref: t.journalEntryId })),
          ],
          notAutomaticReason: !withinCap
            ? `Amount exceeds ₹${(capMinor / 100).toLocaleString("en-IN")} cap.`
            : decision.kind === "ambiguous"
              ? "Multiple candidate journal entries matched; select one to confirm."
              : "Awaiting person confirmation before posting reconciliation.",
        },
      });
      checkpoints += 1;
      results.push({ lineId: lineInput.lineId, paymentRef, amountMinor, decision, outcome: "checkpoint", proposalId: String(proposal._id) });
    } else {
      const item = await raiseAttention({
        tenantId,
        agentId: "bank-matcher",
        kind: "exception",
        severity: decision.crossPartnerBlocked ? "critical" : "warn",
        title: decision.crossPartnerBlocked
          ? `Cross-partner match blocked: ${paymentRef || lineInput.lineId}`
          : `Unmatched bank line: ${paymentRef || lineInput.lineId}`,
        why: decision.reason,
        subject: { type: "bank.statement", id: statementId, label: statement.header?.name ?? statementId },
        amountMinor: absMinor,
        dedupeKey: `bank-matcher:${statementId}:${lineInput.lineId}`,
      });
      attentions += 1;
      results.push({ lineId: lineInput.lineId, paymentRef, amountMinor, decision, outcome: "attention", attentionItemId: String(item._id) });
    }
  }

  return {
    statementId,
    shadowMode: effectiveShadow,
    scanned: unreconciled.length,
    autoReconciled,
    checkpoints,
    attentions,
    crossPartnerBlocked,
    lines: results,
  };
}
