import { z } from "zod";
import type { ClientSession } from "mongoose";
import StatutoryScheme, {
  STATUTORY_SCHEME_CODES,
  type IStatutoryScheme,
  type StatutorySchemeCode,
} from "@/models/hr/StatutoryScheme";
import statutoryPack from "@/packs/in/rates/statutory_schemes.json";

const pfParams = z.object({
  employeeRatePercent: z.number().min(0).max(100),
  employerRatePercent: z.number().min(0).max(100),
  wageCeilingMinor: z.number().int().nonnegative(),
  capEmployeeToCeiling: z.boolean().default(false),
  codeOnWagesAddBackRatio: z.number().min(0).max(1).default(0.5),
});

const epsEdliParams = z.object({
  ratePercent: z.number().min(0).max(100),
  wageCeilingMinor: z.number().int().nonnegative().optional(),
  minAmountMinor: z.number().int().nonnegative().optional(),
  roundToRupee: z.boolean().optional(),
});

const esiParams = z.object({
  employeeRatePercent: z.number().min(0).max(100),
  employerRatePercent: z.number().min(0).max(100),
  wageThresholdMinor: z.number().int().nonnegative(),
});

const ptParams = z.object({
  slabs: z
    .array(
      z.object({
        minGrossMinor: z.number().int().nonnegative(),
        maxGrossMinor: z.number().int().nonnegative().nullable(),
        taxMinor: z.number().int().nonnegative(),
        februaryTaxMinor: z.number().int().nonnegative().optional(),
      }),
    )
    .min(1),
});

const lwfParams = z.object({
  months: z.array(z.number().int().min(1).max(12)).min(1),
  employeeMinor: z.number().int().nonnegative(),
  employerMinor: z.number().int().nonnegative(),
});

const taxRegimeSpec = z.object({
  standardDeductionMinor: z.number().int().nonnegative(),
  rebateThresholdMinor: z.number().int().nonnegative(),
  cessPercent: z.number().min(0).max(100),
  slabs: z
    .array(
      z.object({
        upToMinor: z.number().int().positive().nullable(),
        ratePercent: z.number().min(0).max(100),
      }),
    )
    .min(1),
});

const tds392Params = z.object({
  newRegime: taxRegimeSpec,
  oldRegime: taxRegimeSpec,
});

const gratuityParams = z.object({
  numerator: z.number().int().positive(),
  denominator: z.number().int().positive(),
  ceilingMinor: z.number().int().nonnegative(),
  fixedTermMinYears: z.number().nonnegative().default(1),
  permanentMinYears: z.number().nonnegative().default(5),
});

export const SCHEME_PARAM_SCHEMAS: Record<StatutorySchemeCode, z.ZodTypeAny> = {
  PF: pfParams,
  EPS: epsEdliParams,
  EDLI: epsEdliParams,
  PF_ADMIN: epsEdliParams,
  ESI: esiParams,
  PT: ptParams,
  LWF: lwfParams,
  TDS_392: tds392Params,
  GRATUITY: gratuityParams,
};

export function validateSchemeParams(code: StatutorySchemeCode, params: unknown): Record<string, unknown> {
  const schema = SCHEME_PARAM_SCHEMAS[code];
  if (!schema) throw new Error(`Unsupported statutory scheme code "${code}".`);
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new Error(`Invalid params for scheme ${code}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data as Record<string, unknown>;
}

/**
 * Seeds default statutory schemes from packs/in/rates/statutory_schemes.json cleanly
 * into the tenant collection without overwriting tenant-customized rows.
 */
export async function seedStatutorySchemesForTenant(
  tenantId: string,
  opts?: { session?: ClientSession | null; actorId?: string },
): Promise<{ inserted: number; totalPackRows: number }> {
  let inserted = 0;
  for (const row of statutoryPack.schemes as Array<{
    code: StatutorySchemeCode;
    stateCode?: string;
    effectiveFrom: string;
    source: string;
    params: Record<string, unknown>;
  }>) {
    const validParams = validateSchemeParams(row.code, row.params);
    const effectiveFrom = new Date(row.effectiveFrom);
    const filter: Record<string, unknown> = {
      tenantId,
      code: row.code,
      effectiveFrom,
      stateCode: row.stateCode ?? null,
    };
    const res = await StatutoryScheme.updateOne(
      filter,
      {
        $setOnInsert: {
          tenantId,
          code: row.code,
          ...(row.stateCode ? { stateCode: row.stateCode } : { stateCode: null }),
          effectiveFrom,
          effectiveTo: null,
          params: validParams,
          source: row.source,
          verificationStatus: statutoryPack.verificationStatus ?? "REVIEW_REQUIRED",
          ...(opts?.actorId ? { createdBy: opts.actorId } : {}),
        },
      },
      { upsert: true, session: opts?.session ?? undefined },
    );
    if ((res as any).upsertedCount > 0) inserted += 1;
  }
  return { inserted, totalPackRows: statutoryPack.schemes.length };
}

export type EffectiveSchemeMap = Partial<Record<StatutorySchemeCode, IStatutoryScheme | {
  code: StatutorySchemeCode;
  stateCode?: string;
  effectiveFrom: Date;
  params: Record<string, unknown>;
  source: string;
}>>;

export async function resolveEffectiveSchemes(
  tenantId: string,
  asOf: Date,
  stateCode?: string,
  session?: ClientSession | null,
): Promise<EffectiveSchemeMap> {
  let rows = await StatutoryScheme.find({
    tenantId,
    effectiveFrom: { $lte: asOf },
    $or: [{ effectiveTo: null }, { effectiveTo: { $exists: false } }, { effectiveTo: { $gte: asOf } }],
  })
    .sort({ effectiveFrom: -1 })
    .session(session ?? null)
    .lean<IStatutoryScheme[]>();

  if (!rows.length) {
    await seedStatutorySchemesForTenant(tenantId, { session });
    rows = await StatutoryScheme.find({
      tenantId,
      effectiveFrom: { $lte: asOf },
      $or: [{ effectiveTo: null }, { effectiveTo: { $exists: false } }, { effectiveTo: { $gte: asOf } }],
    })
      .sort({ effectiveFrom: -1 })
      .session(session ?? null)
      .lean<IStatutoryScheme[]>();
  }

  const normalizedState = stateCode ? stateCode.trim().toUpperCase() : undefined;
  const out: EffectiveSchemeMap = {};
  for (const code of STATUTORY_SCHEME_CODES) {
    const forCode = rows.filter((r) => r.code === code);
    const stateMatch = normalizedState
      ? forCode.find((r) => (r.stateCode ?? "").toUpperCase() === normalizedState)
      : undefined;
    const picked = stateMatch ?? forCode.find((r) => !r.stateCode);
    if (picked) out[code] = picked;
  }
  return out;
}

