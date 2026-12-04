import {
  SUPPORT_LEVEL_VALUES,
  type SupportLevel,
} from "@/lib/constants/statuses";
import type { IPlanFeatures } from "@/models/platform/Plan";

const NON_NEG_INT_FIELDS = new Set([
  "maxUsers",
  "maxCompanies",
  "apiRequestsPerMonth",
  "aiCreditsPerMonth",
  "aiCreditsPerSession",
  "aiCreditsPerWeek",
  "aiRequestsPerMonth",
  "automationRunsPerMonth",
  "documentLimitPerMonth",
]);

/**
 * Validates and normalizes a partial `IPlanFeatures` payload so both
 * `managePlan` and `setEntitlementOverride` reject negative/NaN bounds,
 * malformed `modules`/`featureFlags`, invalid `supportLevel`, or unknown keys.
 */
export function sanitizePlanFeaturesPatch<E extends Error>(
  raw: Record<string, unknown>,
  makeError: (message: string, status: number) => E,
): Partial<IPlanFeatures> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw makeError("Features/overrides must be an object.", 400);
  }

  const out: Partial<IPlanFeatures> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;

    if (NON_NEG_INT_FIELDS.has(key)) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        const label = key.startsWith("aiCredits")
          ? `${key} must be a non-negative whole number of AI credit units.`
          : `${key} must be a non-negative whole integer.`;
        throw makeError(label, 400);
      }
      (out as Record<string, unknown>)[key] = value;
    } else if (key === "storageGb") {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw makeError("storageGb must be a non-negative number.", 400);
      }
      out.storageGb = value;
    } else if (key === "supportLevel") {
      if (
        typeof value !== "string" ||
        !(SUPPORT_LEVEL_VALUES as readonly string[]).includes(value)
      ) {
        throw makeError(
          `Invalid supportLevel. Must be one of: ${SUPPORT_LEVEL_VALUES.join(", ")}.`,
          400,
        );
      }
      out.supportLevel = value as SupportLevel;
    } else if (key === "modules") {
      if (!Array.isArray(value)) {
        throw makeError("modules must be an array of module keys.", 400);
      }
      if (value.some((m) => typeof m !== "string" || !m.trim())) {
        throw makeError("The module override contains an invalid module name.", 400);
      }
      out.modules = [...new Set(value.map((m) => (m as string).trim()))];
    } else if (key === "featureFlags") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw makeError("featureFlags must be a key-value map of booleans.", 400);
      }
      const cleanFlags: Record<string, boolean> = {};
      for (const [fk, fv] of Object.entries(value as Record<string, unknown>)) {
        if (!fk.trim() || typeof fv !== "boolean") {
          throw makeError(`featureFlags.${fk || "(empty)"} must be a boolean.`, 400);
        }
        cleanFlags[fk.trim()] = fv;
      }
      out.featureFlags = cleanFlags;
    } else {
      throw makeError(`Unsupported feature field: "${key}".`, 400);
    }
  }

  return out;
}

