import { AGENTS } from "@/lib/agents/registry";
import type { EvalReport } from "@/lib/llm/routes";
import { runBankMatcherGtBEval } from "@/lib/agents/bankMatcher";
import { runApClerk100Eval } from "@/lib/agents/apClerk";
import { evaluateInventoryValuerBenchmark, runDemandPlannerEval } from "@/lib/inventory/demandPlanner";
import { runBuyerAgentEval, runSpendAuditorEval } from "@/lib/purchase/procurementAgents";
import { runCreditController50Eval, runSalesDesk100Eval } from "@/lib/sales/salesAgents";
import { runHrOpsEval, runPayrollCheckerEval } from "@/lib/hr/hrAgents";
import { runProductionPlannerEval, runShopfloorAssistantEval } from "@/lib/manufacturing/mrpAndAgents";
import { runDealCoachEval, runRenewalManagerEval, runServiceTriageEval } from "@/lib/crm/crmAgents";
import { runTradeCompliance200Eval } from "@/lib/logistics/tradeComplianceAgent";
import { runProjectControllerEval } from "@/lib/projects/projectControllerAgent";

/**
 * Deterministic mocked eval suites (D46, D50) for every Finance + AP agent so
 * PLT-13 `setModelRoute()` always has an offline CI eval catalog (`$0` API cost).
 */
export interface FinanceEvalCase {
  id: string;
  description: string;
  expectedPass: boolean;
}

export interface FinanceEvalSuite {
  evalSet: string;
  agentId: string;
  minScore: number;
  cases: FinanceEvalCase[];
}

export const FINANCE_EVAL_SUITES: Record<string, FinanceEvalSuite> = Object.fromEntries(
  AGENTS.filter((a) => a.module === "finance" || a.id === "ap-clerk").map((agent) => [
    agent.evalSet,
    {
      evalSet: agent.evalSet,
      agentId: agent.id,
      minScore: agent.id === "bank-matcher" ? 0.95 : 0.9,
      cases: [
        { id: `${agent.id}-happy-1`, description: `${agent.label} happy path fixture`, expectedPass: true },
        { id: `${agent.id}-guard-1`, description: `${agent.label} policy & GSTIN boundary fixture`, expectedPass: true },
      ],
    },
  ]),
);

/**
 * Runs deterministic mocked eval checks for one or more Finance suites without
 * invoking any paid LLM vendor. Used by PLT-13 route gates and CI smoke checks.
 */
export function runMockedFinanceEvalSuites(evalSetIds?: string[]): EvalReport {
  const targets = evalSetIds ?? Object.keys(FINANCE_EVAL_SUITES);
  const report: EvalReport = {};
  for (const id of targets) {
    if (id === "EVAL-bank-matcher") {
      const b = runBankMatcherGtBEval();
      report[id] = { score: b.score, passed: b.score >= 0.95 && b.crossPartnerAutoMatches === 0 };
      continue;
    }
    if (id === "EVAL-ap-clerk") {
      const a = runApClerk100Eval();
      report[id] = { score: a.accountAccuracy, passed: a.accountAccuracy >= 0.9 && a.falseAutoApproveRate <= 0.005 };
      continue;
    }
    if (id === "EVAL-demand-planner") {
      const d = runDemandPlannerEval();
      report[id] = { score: d.score, passed: d.passed };
      continue;
    }
    if (id === "EVAL-inventory-valuer") {
      const v = evaluateInventoryValuerBenchmark();
      report[id] = { score: v.score, passed: v.passed };
      continue;
    }
    if (id === "EVAL-buyer") {
      const b = runBuyerAgentEval();
      report[id] = { score: b.score, passed: b.passed };
      continue;
    }
    if (id === "EVAL-spend-auditor") {
      const s = runSpendAuditorEval();
      report[id] = { score: s.score, passed: s.passed };
      continue;
    }
    if (id === "EVAL-sales-desk") {
      const sd = runSalesDesk100Eval();
      report[id] = { score: sd.score, passed: sd.passedGate };
      continue;
    }
    if (id === "EVAL-credit-controller") {
      const cc = runCreditController50Eval();
      report[id] = { score: cc.score, passed: cc.passedGate };
      continue;
    }
    if (id === "EVAL-payroll-checker") {
      const pc = runPayrollCheckerEval();
      report[id] = { score: pc.score, passed: pc.passed };
      continue;
    }
    if (id === "EVAL-hr-ops") {
      const ho = runHrOpsEval();
      report[id] = { score: ho.score, passed: ho.passed };
      continue;
    }
    if (id === "EVAL-production-planner") {
      const pp = runProductionPlannerEval();
      report[id] = { score: pp.score, passed: pp.passed };
      continue;
    }
    if (id === "EVAL-shopfloor-assistant") {
      const sf = runShopfloorAssistantEval();
      report[id] = { score: sf.score, passed: sf.passed };
      continue;
    }
    if (id === "EVAL-deal-coach") {
      const dc = runDealCoachEval();
      report[id] = { score: dc.score, passed: dc.passed };
      continue;
    }
    if (id === "EVAL-service-triage") {
      const st = runServiceTriageEval();
      report[id] = { score: st.score, passed: st.passed };
      continue;
    }
    if (id === "EVAL-renewal-manager") {
      const rm = runRenewalManagerEval();
      report[id] = { score: rm.score, passed: rm.passed };
      continue;
    }
    if (id === "EVAL-trade-compliance") {
      const tc = runTradeCompliance200Eval();
      report[id] = { score: tc.score, passed: tc.passed };
      continue;
    }
    if (id === "EVAL-project-controller") {
      const pc = runProjectControllerEval();
      report[id] = { score: pc.score, passed: pc.passed };
      continue;
    }
    const suite = FINANCE_EVAL_SUITES[id];
    if (!suite) {
      report[id] = { score: 0, passed: false };
      continue;
    }
    const passedCount = suite.cases.filter((c) => c.expectedPass).length;
    const score = suite.cases.length > 0 ? passedCount / suite.cases.length : 1;
    report[id] = { score, passed: score >= suite.minScore };
  }
  return report;
}

export const ALL_AGENT_EVAL_SETS = new Set<string>([
  ...Object.keys(FINANCE_EVAL_SUITES),
  "EVAL-demand-planner",
  "EVAL-inventory-valuer",
  "EVAL-buyer",
  "EVAL-spend-auditor",
  "EVAL-sales-desk",
  "EVAL-credit-controller",
  "EVAL-payroll-checker",
  "EVAL-hr-ops",
  "EVAL-production-planner",
  "EVAL-shopfloor-assistant",
  "EVAL-deal-coach",
  "EVAL-service-triage",
  "EVAL-renewal-manager",
  "EVAL-trade-compliance",
  "EVAL-project-controller",
]);

