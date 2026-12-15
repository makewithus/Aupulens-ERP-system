/**
 * Fields an account derives from its class (PRD §66.2 "derived ... written by the server from the
 * profile; never accepted from a request"). Also fills the legacy statement group for accounts that
 * have none, so reports stop showing them as "Off Balance" (§66.0 finding 2) until ACC-12 replaces
 * the legacy report path.
 */
import { REGISTRY_VERSION, getAccountClass, type AccountClassId } from "./registry";

const LEGACY_GROUP = {
  ASSET: "asset",
  LIABILITY: "liability",
  EQUITY: "equity",
  INCOME: "income",
  EXPENSE: "expense",
} as const;

export function classDerivedFields(classId: AccountClassId) {
  const c = getAccountClass(classId);
  return {
    nature: c.nature,
    element: c.element,
    normalBalance: c.normalBalance,
    controlRole: c.controlRole,
    partyType: c.partyType,
    manualPosting: c.manualPosting,
    isPosting: c.isPosting,
    plLayer: c.plLayer,
    classProfileVersion: REGISTRY_VERSION,
  };
}

/** Legacy fields to set only where the account has none (never overwrites existing data). */
export function legacyFallbackFields(classId: AccountClassId) {
  const c = getAccountClass(classId);
  return {
    internal_group: c.element ? LEGACY_GROUP[c.element] : undefined,
    ...(c.contraOf ? { is_contra_account: true, normal_balance: c.normalBalance === "CREDIT" ? "credit" : "debit" } : {}),
  } as { internal_group?: string; is_contra_account?: boolean; normal_balance?: "debit" | "credit" };
}
