import mongoose, { Types } from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import CountryPack from "@/models/finance/CountryPack";
import CountryPackRate from "@/models/finance/CountryPackRate";
import Organization from "@/models/admin/Organization";
import OrgUnit from "@/models/admin/OrgUnit";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { getBuiltInPack, listBuiltInPacks } from "./builtIn";
import { type RateRow, effectiveRows, getBuiltInRateTable, listBuiltInRateTables, rateDay } from "./rateTables";
import {
  type AccountingStandard,
  type CountryPackDefinition,
  type CountryPackId,
  CountryPackError,
  type EntityPackSelection,
  type ResolvedEntityPack,
  isCountryPackId,
  normalizeCountryToPackId,
  packIdToCountryName,
  resolveAccountingStandard,
} from "./contract";

const DEFAULT_CACHE_TTL_MS = 60_000;
const _packDefCache = new Map<string, { value: CountryPackDefinition; expiresAt: number }>();

export function clearCountryPackCache(): void {
  _packDefCache.clear();
}

export async function ensureBuiltInCountryPacks(): Promise<void> {
  const packs = listBuiltInPacks();
  for (const pack of packs) {
    await CountryPack.updateOne(
      { packId: pack.packId, version: pack.version },
      { $setOnInsert: pack },
      { upsert: true },
    );
  }
}

async function resolvePackDefinition(packId: CountryPackId, version = 1): Promise<CountryPackDefinition> {
  const cacheKey = `${packId}:${version}`;
  const now = Date.now();
  const cached = _packDefCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const fromDb = await CountryPack.findOne({ packId, version }).lean<CountryPackDefinition | null>();
  const resolved = fromDb ? (fromDb as CountryPackDefinition) : getBuiltInPack(packId);
  _packDefCache.set(cacheKey, { value: resolved, expiresAt: now + DEFAULT_CACHE_TTL_MS });
  return resolved;
}

/**
 * Returns true if the workspace already has any posted accounting document or posted account activity.
 * Once true, the entity's countryPack and accountingStandard are permanently immutable (`AC-CP-01`).
 */
export async function hasPostedAccountingDocuments(tenantId: string): Promise<boolean> {
  const [postedJournal, postedAccount] = await Promise.all([
    JournalEntry.exists({ tenantId, status: DOCUMENT_STATUS.POSTED }),
    Account.exists({ tenantId, firstPostedAt: { $ne: null } }),
  ]);
  return Boolean(postedJournal || postedAccount);
}

export async function assertCountryPackMutable(
  tenantId: string,
  actionLabel = "Country pack and accounting standard",
): Promise<void> {
  if (await hasPostedAccountingDocuments(tenantId)) {
    throw new CountryPackError(
      "COUNTRY_PACK_LOCKED",
      409,
      `${actionLabel} cannot be changed after the first posted accounting document. Create a new entity instead.`,
    );
  }
}

function selectionFromOrg(org: {
  settings?: {
    country?: string;
    countryPack?: { packId?: unknown; version?: number; accountingStandard?: unknown; lockedAt?: Date };
  };
} | null): EntityPackSelection {
  const rawPack = org?.settings?.countryPack;
  const packId = isCountryPackId(rawPack?.packId)
    ? rawPack.packId
    : normalizeCountryToPackId(org?.settings?.country);
  const accountingStandard = resolveAccountingStandard(packId, rawPack?.accountingStandard);
  return {
    packId,
    version: typeof rawPack?.version === "number" && rawPack.version >= 1 ? rawPack.version : 1,
    accountingStandard,
    lockedAt: rawPack?.lockedAt ?? null,
  };
}

function selectionFromOrgUnit(unit: {
  countryPack?: { packId?: unknown; version?: number; accountingStandard?: unknown; lockedAt?: Date };
} | null, fallback: EntityPackSelection): EntityPackSelection {
  const rawPack = unit?.countryPack;
  if (!rawPack || (!rawPack.packId && !rawPack.accountingStandard)) {
    return fallback;
  }
  const packId = isCountryPackId(rawPack.packId) ? rawPack.packId : fallback.packId;
  const accountingStandard = resolveAccountingStandard(
    packId,
    rawPack.accountingStandard ?? (packId === fallback.packId ? fallback.accountingStandard : undefined),
  );
  return {
    packId,
    version: typeof rawPack.version === "number" && rawPack.version >= 1 ? rawPack.version : fallback.version,
    accountingStandard,
    lockedAt: rawPack.lockedAt ?? fallback.lockedAt ?? null,
  };
}

function isOrgAlias(tenantId: string, entityId?: string): boolean {
  return !entityId || entityId === "default" || entityId === "current" || entityId === tenantId;
}

/**
 * Resolve the effective country pack for a tenant or specific Company-level `OrgUnit`.
 */
export async function getPack(tenantId: string, entityId?: string): Promise<ResolvedEntityPack> {
  const [org, posted] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("subdomain settings").lean<{
      subdomain: string;
      settings?: {
        country?: string;
        countryPack?: { packId?: unknown; version?: number; accountingStandard?: unknown; lockedAt?: Date };
      };
    } | null>(),
    hasPostedAccountingDocuments(tenantId),
  ]);

  const orgSelection = selectionFromOrg(org);

  if (isOrgAlias(tenantId, entityId)) {
    const resolvedEntityId =
      entityId && entityId !== "default" && entityId !== "current"
        ? entityId
        : org?.subdomain ?? tenantId;
    const pack = await resolvePackDefinition(orgSelection.packId, orgSelection.version);
    return {
      tenantId,
      entityId: resolvedEntityId,
      entityType: "organization",
      selection: orgSelection,
      locked: Boolean(orgSelection.lockedAt) || posted,
      hasPostedDocuments: posted,
      pack,
    };
  }

  if (!Types.ObjectId.isValid(entityId!)) {
    throw new CountryPackError("ENTITY_NOT_FOUND", 404, `Entity "${entityId}" not found.`);
  }

  const unit = await OrgUnit.findOne({ _id: entityId, tenantId })
    .select("level countryPack")
    .lean<{
      _id: mongoose.Types.ObjectId;
      level: string;
      countryPack?: { packId?: unknown; version?: number; accountingStandard?: unknown; lockedAt?: Date };
    } | null>();

  if (!unit) {
    throw new CountryPackError("ENTITY_NOT_FOUND", 404, `Entity "${entityId}" not found.`);
  }
  if (unit.level !== "Company") {
    throw new CountryPackError(
      "COMPANY_LEVEL_REQUIRED",
      422,
      `Country pack configuration applies only to Company-level org units (got "${unit.level}").`,
    );
  }

  const selection = selectionFromOrgUnit(unit, orgSelection);
  const pack = await resolvePackDefinition(selection.packId, selection.version);
  return {
    tenantId,
    entityId: String(unit._id),
    entityType: "org_unit",
    selection,
    locked: Boolean(selection.lockedAt) || posted,
    hasPostedDocuments: posted,
    pack,
  };
}

/**
 * Update an organization or Company-level `OrgUnit` country pack & accounting standard.
 * Enforces immutability after the first posted accounting document (`AC-CP-01`).
 */
export async function setEntityCountryPack(input: {
  tenantId: string;
  entityId?: string;
  packId?: unknown;
  accountingStandard?: unknown;
}): Promise<ResolvedEntityPack> {
  const current = await getPack(input.tenantId, input.entityId);

  const nextPackId: CountryPackId =
    input.packId !== undefined
      ? isCountryPackId(input.packId)
        ? input.packId
        : (() => {
            throw new CountryPackError(
              "INVALID_COUNTRY_PACK",
              422,
              `Unsupported country pack "${String(input.packId)}". Supported packs: IN, US.`,
            );
          })()
      : current.selection.packId;

  const nextStandard: AccountingStandard =
    input.accountingStandard !== undefined
      ? resolveAccountingStandard(nextPackId, input.accountingStandard)
      : nextPackId === current.selection.packId
        ? current.selection.accountingStandard
        : resolveAccountingStandard(nextPackId);

  const unchanged =
    nextPackId === current.selection.packId && nextStandard === current.selection.accountingStandard;

  if (unchanged) {
    return current;
  }

  await assertCountryPackMutable(input.tenantId);

  const nextSelection = {
    packId: nextPackId,
    version: 1,
    accountingStandard: nextStandard,
  };

  if (current.entityType === "org_unit") {
    await OrgUnit.updateOne(
      { _id: current.entityId, tenantId: input.tenantId, level: "Company" },
      { $set: { countryPack: nextSelection } },
    );
  } else {
    const updated = await Organization.updateOne(
      { subdomain: input.tenantId },
      {
        $set: {
          "settings.countryPack": nextSelection,
          "settings.country": packIdToCountryName(nextPackId),
        },
      },
    );
    if (updated.matchedCount === 0) {
      throw new CountryPackError("ENTITY_NOT_FOUND", 404, `Organization "${input.tenantId}" not found.`);
    }
  }

  return getPack(input.tenantId, input.entityId);
}

/** Seed the bundled rate tables into `country_pack_rates`; never overwrites a stored row (LOC-02). */
export async function ensureBuiltInCountryPackRates(): Promise<void> {
  for (const t of listBuiltInRateTables()) {
    if (t.rows.length === 0) continue;
    await CountryPackRate.bulkWrite(
      t.rows.map((row) => ({
        updateOne: {
          filter: { packId: t.packId, table: t.table, key: row.key, effectiveFrom: row.effectiveFrom },
          update: { $setOnInsert: { effectiveTo: row.effectiveTo ?? null, tableVersion: t.version, value: row.value } },
          upsert: true,
        },
      })),
    );
  }
}

export interface ResolvedRates {
  packId: CountryPackId;
  packVersion: number;
  table: string;
  tableVersion: number;
  asOf: string;
  source: "db" | "builtin";
  rows: RateRow[];
}

/**
 * Rates of the entity's pack in force on `asOf` (§62.5.1: a rate is read for the transaction date).
 * Stored rows win; the bundled table is the fallback when none are stored. Only tables the pack declares.
 */
export async function getRates(input: {
  tenantId: string;
  entityId?: string;
  table: string;
  asOf?: Date | string;
  key?: string;
}): Promise<ResolvedRates> {
  const asOf = rateDay(input.asOf);
  const resolved = await getPack(input.tenantId, input.entityId);
  const { pack } = resolved;
  const declared = [...pack.taxEngines.indirect.rateTables, ...pack.taxEngines.withholding.rateTables, ...pack.payroll.rateTables];
  if (!declared.includes(input.table)) {
    throw new CountryPackError("UNKNOWN_RATE_TABLE", 404, `Pack ${pack.packId} has no rate table "${input.table}" (tables: ${declared.join(", ") || "none"}).`);
  }
  const filter = { packId: pack.packId, table: input.table, effectiveFrom: { $lte: asOf }, ...(input.key ? { key: input.key } : {}) };
  const stored = await CountryPackRate.find(filter).sort({ _id: 1 }).lean();
  const builtIn = getBuiltInRateTable(pack.packId, input.table);
  const rows: RateRow[] = stored.length > 0
    ? stored.map((r) => ({ key: r.key, effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo ?? null, value: r.value }))
    : (builtIn?.rows ?? []).filter((r) => !input.key || r.key === input.key);
  return {
    packId: pack.packId,
    packVersion: resolved.selection.version,
    table: input.table,
    tableVersion: stored.length > 0 ? Math.max(...stored.map((r) => r.tableVersion)) : builtIn?.version ?? 0,
    asOf,
    source: stored.length > 0 ? "db" : "builtin",
    rows: effectiveRows(rows, asOf),
  };
}
