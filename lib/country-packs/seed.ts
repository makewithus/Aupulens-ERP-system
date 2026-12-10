/**
 * D17(7a): seed the bundled country pack data into `country_packs`, `country_pack_rates` and
 * `statement_templates`. `planPackSeed` reads only and reports, per collection, what is missing, what is
 * already stored as bundled and what is stored differently (drift); `applyPackSeed` inserts only the
 * missing documents ($setOnInsert): stored documents are versioned data and are never overwritten, so
 * drift is reported for a person to resolve (a change ships as a new pack, table or template version).
 * Called by `scripts/country-packs/seed.ts` (dry run by default).
 */
import CountryPack from "@/models/finance/CountryPack";
import CountryPackRate from "@/models/finance/CountryPackRate";
import StatementTemplate from "@/models/finance/StatementTemplate";
import { listSoceTemplates, listTemplates } from "@/lib/accounting/statements/templates";
import { listBuiltInPacks } from "./builtIn";
import { listBuiltInRateTables } from "./rateTables";

type Desired = { key: Record<string, unknown>; doc: Record<string, unknown> };
export type SeedCollectionPlan = { collection: string; missing: string[]; same: number; drift: string[] };

const META = new Set(["_id", "__v", "createdAt", "updatedAt"]);
/** JSON with keys sorted and storage metadata left out, so stored and bundled documents compare by content. */
export function canonical(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k, x]) => !META.has(k) && x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, norm(x)]));
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

function desired(): Record<string, { model: typeof CountryPack | typeof CountryPackRate | typeof StatementTemplate; docs: Desired[] }> {
  return {
    country_packs: {
      model: CountryPack,
      docs: listBuiltInPacks().map((p) => ({ key: { packId: p.packId, version: p.version }, doc: p as unknown as Record<string, unknown> })),
    },
    country_pack_rates: {
      model: CountryPackRate,
      docs: listBuiltInRateTables().flatMap((t) =>
        t.rows.map((r) => ({
          key: { packId: t.packId, table: t.table, key: r.key, effectiveFrom: r.effectiveFrom },
          doc: { packId: t.packId, table: t.table, key: r.key, effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo ?? null, tableVersion: t.version, value: r.value },
        })),
      ),
    },
    statement_templates: {
      model: StatementTemplate,
      docs: [...listTemplates(), ...listSoceTemplates()].map((t) => ({
        key: { templateId: t.templateId, version: t.version },
        doc: { templateId: t.templateId, version: t.version, packId: t.packId, layoutId: t.layoutId, statement: t.statement, definition: t as unknown as Record<string, unknown> },
      })),
    },
  };
}

const label = (key: Record<string, unknown>) => Object.values(key).join("/");

export async function planPackSeed(): Promise<SeedCollectionPlan[]> {
  const out: SeedCollectionPlan[] = [];
  for (const [collection, { model, docs }] of Object.entries(desired())) {
    const plan: SeedCollectionPlan = { collection, missing: [], same: 0, drift: [] };
    for (const d of docs) {
      const stored = await (model as typeof CountryPack).findOne(d.key).lean();
      if (!stored) plan.missing.push(label(d.key));
      else if (canonical(stored) === canonical(d.doc)) plan.same++;
      else plan.drift.push(label(d.key));
    }
    out.push(plan);
  }
  return out;
}

/** Inserts what is missing; returns the number inserted per collection. Never updates a stored document. */
export async function applyPackSeed(): Promise<Record<string, number>> {
  const inserted: Record<string, number> = {};
  for (const [collection, { model, docs }] of Object.entries(desired())) {
    if (!docs.length) {
      inserted[collection] = 0;
      continue;
    }
    const res = await (model as typeof CountryPack).bulkWrite(
      docs.map((d) => ({ updateOne: { filter: d.key, update: { $setOnInsert: d.doc }, upsert: true } })),
      { ordered: false },
    );
    inserted[collection] = res.upsertedCount;
  }
  return inserted;
}
