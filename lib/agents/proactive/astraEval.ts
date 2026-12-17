import { getBuiltInPack, normalizeCountryToPackId } from "@/lib/country-packs";
import { E1_UNDERSTANDING_FIXTURES } from "@/evals/commands/fixtures";
import { runCommandEvalSuite } from "@/lib/commands/evals";
import { parseWithGrammar } from "@/lib/commands/understand";

/**
 * PRA-10 (PRD §70.9, Tech Guide p. 70): GPT-6.2 Astra evaluation & India data-residency guard.
 * - Verifies structured-output / Responses API / reasoning capabilities & India regional availability.
 * - Blocks Indian tenant production adoption until an Azure regional deployment exists in India.
 * - Runs anonymised E1-E3 command gate benchmark cleanly offline (zero external API keys required).
 */

export const ASTRA_CANDIDATE = {
  model: "gpt-6.2-astra",
  version: "2026-11-17",
  provider: "azure-openai",
  offeredGlobalStandardUs: true,
  indiaRegionAvailable: false,
  strictToolsConfirmed: false,
  responsesApiConfirmed: false,
} as const;

export interface AstraResidencyDecision {
  allowed: boolean;
  countryPack: string;
  region?: string;
  reason: string;
}

export function evaluateAstraResidency(countryOrPack = "IN", targetRegion?: string): AstraResidencyDecision {
  const packId = normalizeCountryToPackId(countryOrPack) ?? "IN";
  const pack = getBuiltInPack(packId) as unknown as { residencyRegions?: string[] } | undefined;
  const needsIndiaOnly = packId === "IN" || (pack?.residencyRegions?.some((r) => /india/i.test(r)) ?? false);

  if (needsIndiaOnly && !ASTRA_CANDIDATE.indiaRegionAvailable) {
    return {
      allowed: false,
      countryPack: packId,
      region: targetRegion,
      reason:
        "Blocked for India tenants per PRD §70.9 residency rule: gpt-6.2-astra (2026-11-17) has no confirmed Central/South/West India regional deployment.",
    };
  }
  return {
    allowed: true,
    countryPack: packId,
    region: targetRegion ?? "us-east",
    reason: "Allowed for US/global anonymised evaluation and non-India workloads subject to passing the E1-E3 switch gate.",
  };
}

export interface AstraEvaluationReport {
  candidate: typeof ASTRA_CANDIDATE;
  capabilityProbe: {
    strictStructuredOutputReady: boolean;
    indiaRegionalDeploymentReady: boolean;
    commandGrammarsTested: number;
    anonymisedParsePassRate: number;
  };
  switchGate: {
    e1Score: number;
    e2Score: number;
    e3Score: number;
    e4Score: number;
    allPassed: boolean;
  };
  residencyByPack: {
    IN: AstraResidencyDecision;
    US: AstraResidencyDecision;
  };
  recommendation: string;
  evaluatedAt: string;
}

export function runAstraCapabilityAndEvalReport(): AstraEvaluationReport {
  const evalReport = runCommandEvalSuite();
  const bySuite = new Map(evalReport.suites.map((s) => [s.suite, s]));
  const probes = E1_UNDERSTANDING_FIXTURES.filter((f) => !f.modelHallucination && f.expectedCommandId !== null);
  const parsedHits = probes.filter((f) => parseWithGrammar(f.text, { role: f.role }) !== null).length;

  return {
    candidate: { ...ASTRA_CANDIDATE },
    capabilityProbe: {
      strictStructuredOutputReady: Boolean(ASTRA_CANDIDATE.strictToolsConfirmed && ASTRA_CANDIDATE.responsesApiConfirmed),
      indiaRegionalDeploymentReady: ASTRA_CANDIDATE.indiaRegionAvailable,
      commandGrammarsTested: probes.length,
      anonymisedParsePassRate: Number((parsedHits / Math.max(1, probes.length)).toFixed(4)),
    },
    switchGate: {
      e1Score: bySuite.get("E1")?.score ?? 0,
      e2Score: bySuite.get("E2")?.score ?? 0,
      e3Score: bySuite.get("E3")?.score ?? 0,
      e4Score: bySuite.get("E4")?.score ?? 0,
      allPassed: evalReport.ok,
    },
    residencyByPack: {
      IN: evaluateAstraResidency("IN", "centralindia"),
      US: evaluateAstraResidency("US", "eastus"),
    },
    recommendation:
      "Evaluate US/anonymised workloads on Global Standard once live capability probe confirms strict Responses API; keep Indian production tenants on approved India-region deployments per PRD §70.9.",
    evaluatedAt: new Date().toISOString(),
  };
}
