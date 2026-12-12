/**
 * LOC-01 (§62.4 / §62.5 / P9): country-pack contracts, defaults, and pure validation.
 * All country codes and country-specific branching live inside `lib/country-packs/` and `packs/`.
 */

export const COUNTRY_PACK_IDS = ["IN", "US"] as const;
export type CountryPackId = (typeof COUNTRY_PACK_IDS)[number];

export const ACCOUNTING_STANDARDS = ["IND_AS", "IGAAP", "US_GAAP"] as const;
export type AccountingStandard = (typeof ACCOUNTING_STANDARDS)[number];

export const PACK_STANDARDS: Record<CountryPackId, readonly AccountingStandard[]> = {
  IN: ["IND_AS", "IGAAP"],
  US: ["US_GAAP"],
};

export interface StatementLayoutRef {
  layoutId: string;
  standard: AccountingStandard;
  statementType: "bs" | "pl" | "cf" | "soce" | "ci";
  title: string;
}

export interface CountryPackDefinition {
  packId: CountryPackId;
  version: number;
  name: string;
  status: "active" | "provision";
  supportedStandards: AccountingStandard[];
  defaultAccountingStandard: AccountingStandard;
  presentation: {
    currency: string;
    currencySymbol: string;
    digitGrouping: "lakh_crore" | "thousands_millions";
    dateFormat: "DD-MM-YYYY" | "MM/DD/YYYY";
    fiscalYearDefault: {
      startMonth: number;
      startDay: number;
      configurable: boolean;
    };
    measurement: "metric" | "us_customary";
    terminology: Record<string, string>;
  };
  statementLayouts: StatementLayoutRef[];
  coaTemplateRef: { packId: string; version: number };
  classificationRulesRef: { packId: string; version: number };
  revenueRules: {
    standard: string;
    sspMethod: "adjusted_market" | "expected_cost_plus_margin" | "residual";
    contractBalances: { contractAssetAccount: string; contractLiabilityAccount: string };
  };
  taxEngines: {
    indirect: { engine: string; rateTables: string[] };
    withholding: { engine: string; rateTables: string[] };
    incomeTaxHooks: string[];
  };
  identifiers: Array<{ code: string; label: string }>;
  payroll: { engine: string; rateTables: string[] };
  eDocuments: string[];
  trade: { customsSystem: string; hsCodeDigits: number; exporterId: string };
  inventory: { allowedCostMethods: string[]; writeDown: "nrv" | "lcm_or_nrv" };
  privacy: {
    framework: string;
    /** PLT-13 (owner decision, 4 Dec): where AI inference may run for this pack's tenants. */
    aiResidency?: { providers: string[]; regions: string[]; globalBatch: boolean };
  };
  calendar: Array<{ id: string; title: string; cadence: string; dueDay: number }>;
  printFormats: Record<string, string>;
  nav: Array<Record<string, unknown>>;
  agents: { workflows: string[]; neverAutonomous: string[] };
  fixtures: string[];
}

export interface EntityPackSelection {
  packId: CountryPackId;
  version: number;
  accountingStandard: AccountingStandard;
  lockedAt?: Date | null;
}

export interface ResolvedEntityPack {
  tenantId: string;
  entityId: string;
  entityType: "organization" | "org_unit";
  selection: EntityPackSelection;
  locked: boolean;
  hasPostedDocuments: boolean;
  pack: CountryPackDefinition;
}

export type CountryPackErrorCode =
  | "INVALID_COUNTRY_PACK"
  | "INCOMPATIBLE_STANDARD"
  | "COUNTRY_PACK_LOCKED"
  | "ENTITY_NOT_FOUND"
  | "COMPANY_LEVEL_REQUIRED"
  | "UNKNOWN_RATE_TABLE"
  | "INVALID_AS_OF";

export class CountryPackError extends Error {
  constructor(
    public readonly code: CountryPackErrorCode,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CountryPackError";
  }
}

export function isCountryPackId(value: unknown): value is CountryPackId {
  return typeof value === "string" && (COUNTRY_PACK_IDS as readonly string[]).includes(value);
}

export function isAccountingStandard(value: unknown): value is AccountingStandard {
  return typeof value === "string" && (ACCOUNTING_STANDARDS as readonly string[]).includes(value);
}

/**
 * Pure mapping from free-text org country labels (`"India"`, `"United States"`, `"US"`, etc.)
 * to a shipped pack id. Keeping this inside `lib/country-packs/` ensures no other finance module
 * branches on country strings (`AC-CP-02`).
 */
export function normalizeCountryToPackId(country?: unknown): CountryPackId {
  const raw = typeof country === "string" ? country.trim().toLowerCase() : "";
  if (raw === "us" || raw === "usa" || raw === "united states" || raw === "united states of america") {
    return "US";
  }
  return "IN";
}

export function defaultStandardForPack(packId: CountryPackId): AccountingStandard {
  return PACK_STANDARDS[packId][0];
}

export function resolveAccountingStandard(packId: CountryPackId, requested?: unknown): AccountingStandard {
  if (requested === undefined || requested === null || requested === "") {
    return defaultStandardForPack(packId);
  }
  if (!isAccountingStandard(requested)) {
    throw new CountryPackError(
      "INCOMPATIBLE_STANDARD",
      422,
      `Unknown accounting standard "${String(requested)}". Expected one of: ${ACCOUNTING_STANDARDS.join(", ")}.`,
    );
  }
  const allowed = PACK_STANDARDS[packId];
  if (!allowed.includes(requested)) {
    throw new CountryPackError(
      "INCOMPATIBLE_STANDARD",
      422,
      `Accounting standard ${requested} is not supported by country pack ${packId} (supported: ${allowed.join(", ")}).`,
    );
  }
  return requested;
}

export function packIdToCountryName(packId: CountryPackId): string {
  return packId === "US" ? "United States" : "India";
}

/**
 * Pure helper safe for edge/signup routes to stamp an initial `settings.countryPack`
 * onto newly created organizations.
 */
export function buildInitialCountryPack(
  country?: unknown,
  accountingStandard?: unknown,
): { packId: CountryPackId; version: number; accountingStandard: AccountingStandard } {
  const packId = normalizeCountryToPackId(country);
  return {
    packId,
    version: 1,
    accountingStandard: resolveAccountingStandard(packId, accountingStandard),
  };
}

