/**
 * COA-05a: starting charts as pack data (PRD §67.8).
 *
 * A starting chart is a base file plus zero or more addition files (business type, legal form, Ind AS),
 * each versioned pack data. This module checks the files against the class registry, composes them in
 * the order given, and creates the accounts for one tenant. It does not decide which additions a
 * tenant gets: onboarding (the COA agent, §62.3.2) passes them in. Signup still uses the old seeders
 * until COA-05b (with ACC-08).
 */
import type { ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import { getAccountClass, isAccountClassId, type AccountClassId } from "@/lib/accounting/classes/registry";
import { assertCodeInRange } from "@/lib/accounting/accountLifecycle";
import AccountRole from "@/models/finance/AccountRole";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import inBase from "@/packs/in/coa/base.json";
import inServices from "@/packs/in/coa/services.json";
import inSaas from "@/packs/in/coa/saas.json";
import inTrading from "@/packs/in/coa/trading.json";
import inManufacturing from "@/packs/in/coa/manufacturing.json";
import inContractor from "@/packs/in/coa/contractor.json";
import inProprietorship from "@/packs/in/coa/proprietorship.json";
import inIndAs from "@/packs/in/coa/ind-as.json";

export interface ChartRow {
  code: string;
  name: string;
  accountClass: string;
  /** §67.8 "stays inactive until used": created with status inactive. */
  inactive?: boolean;
  /** §67.8 note placement (ROU, OCI). Written to the account; other subtypes come from classificationRules (§62.3). */
  subtype?: string;
}

export interface BaseChartFile {
  id: string;
  version: number;
  accounts: ChartRow[];
}

export interface ChartAdditionFile {
  id: string;
  version: number;
  add?: ChartRow[];
  /** Codes of base rows this addition removes (for example a proprietorship drops share capital). */
  remove?: string[];
  /** Codes of rows that stay but start inactive. */
  inactive?: string[];
}

/** India pack, §67.8 (aligned with the §49A fixtures on 6 Dec 2026). */
export const IN_COA_PACK = {
  base: inBase as BaseChartFile,
  additions: {
    services: inServices as ChartAdditionFile,
    saas: inSaas as ChartAdditionFile,
    trading: inTrading as ChartAdditionFile,
    manufacturing: inManufacturing as ChartAdditionFile,
    contractor: inContractor as ChartAdditionFile,
    proprietorship: inProprietorship as ChartAdditionFile,
    "ind-as": inIndAs as ChartAdditionFile,
  },
} as const;
export type InCoaAddition = keyof typeof IN_COA_PACK.additions;
export const IN_COA_ADDITIONS = Object.keys(IN_COA_PACK.additions) as InCoaAddition[];

/** The India starting chart for the additions onboarding chose, in the order given. */
export function inStartingChart(additions: InCoaAddition[] = []): ChartRow[] {
  return composeChart(IN_COA_PACK.base, additions.map((id) => IN_COA_PACK.additions[id]));
}

/** Validates an optional list of India pack additions and returns the composed chart rows. */
export function resolveInStartingChart(rawAdditions?: unknown): { additions: InCoaAddition[]; rows: ChartRow[] } {
  if (rawAdditions === undefined || rawAdditions === null) {
    return { additions: [], rows: inStartingChart([]) };
  }
  if (!Array.isArray(rawAdditions)) {
    throw new StartingChartError(["coaAdditions must be an array of addition pack identifiers"]);
  }
  const unknown = rawAdditions.filter((id) => typeof id !== "string" || !(id in IN_COA_PACK.additions));
  if (unknown.length > 0) {
    throw new StartingChartError([`Unknown starting-chart addition(s): ${unknown.join(", ")}`]);
  }
  const additions = rawAdditions as InCoaAddition[];
  return { additions, rows: inStartingChart(additions) };
}

/**
 * Chart rows for a new company. Every new company starts with the stock engine on, and a receipt needs the stock and
 * GRNI accounts, so they are added whatever the company chose. Only the pack's accounts: its "inactive" list would
 * switch off service revenue. The sign-up screen asks for the industry, not for packs, so "Manufacturing" adds that
 * pack; without it work in progress and finished goods would share the stock account.
 */
export function newCompanyChartRows(rawAdditions: unknown, kernel: { inventory?: { enabled?: boolean } }, industry?: unknown): ChartRow[] {
  const { additions, rows } = resolveInStartingChart(rawAdditions ?? (industry === "Manufacturing" ? ["manufacturing"] : undefined));
  if (!kernel.inventory?.enabled || additions.includes("trading")) return rows;
  const { id, version, add } = IN_COA_PACK.additions.trading;
  return composeChart(IN_COA_PACK.base, [...additions.map((a) => IN_COA_PACK.additions[a]), { id, version, add }]);
}

export class StartingChartError extends Error {
  constructor(readonly problems: string[]) {
    super(`Starting chart is invalid: ${problems.join("; ")}`);
    this.name = "StartingChartError";
  }
}

/** A copy with code and name trimmed, so checking, composing and writing all see the same values. */
function cleanRow(row: ChartRow): ChartRow {
  return { ...row, code: String(row.code ?? "").trim(), name: String(row.name ?? "").trim() };
}

/** Every problem in a list of rows: blank code or name, unknown or group class, code outside the class's block, duplicates. */
export function checkChartRows(rows: ChartRow[]): string[] {
  const problems: string[] = [];
  const codes = new Set<string>();
  const names = new Set<string>();
  for (const row of rows.map(cleanRow)) {
    const at = `${row.code} ${row.name}`;
    if (!row.name) problems.push(`${row.code}: name is blank`);
    if (!row.code) {
      problems.push(`${row.name}: code is blank`); // assertCodeInRange accepts a blank code, so check here
    } else if (!isAccountClassId(row.accountClass)) {
      problems.push(`${at}: unknown class "${row.accountClass}"`);
    } else if (row.accountClass === "group") {
      problems.push(`${at}: a group cannot be a seeded posting account`);
    } else {
      try {
        assertCodeInRange(row.accountClass, row.code);
      } catch {
        problems.push(`${at}: code is not 6 digits in the ${row.accountClass} block`);
      }
    }
    if (row.code && codes.has(row.code)) problems.push(`${at}: code used twice`);
    const key = row.name.toLowerCase();
    if (key && names.has(key)) problems.push(`${at}: name used twice`);
    if (row.code) codes.add(row.code);
    if (key) names.add(key);
  }
  return problems;
}

/**
 * Base rows, then each addition in order (remove, mark inactive, add). An added row identical to one
 * already in the chart (same code, name and class, e.g. 510910 in both Trading and Manufacturing) is
 * kept once; the same code with a different name or class is still an error. Throws with every problem found.
 */
export function composeChart(base: BaseChartFile, additions: ChartAdditionFile[] = []): ChartRow[] {
  const problems: string[] = [];
  let rows = base.accounts.map(cleanRow);
  for (const file of additions) {
    const remove = (file.remove ?? []).map((c) => String(c).trim());
    for (const code of remove) {
      if (!rows.some((r) => r.code === code)) problems.push(`${file.id}: removes ${code}, which is not in the chart`);
    }
    rows = rows.filter((r) => !remove.includes(r.code));
    for (const code of (file.inactive ?? []).map((c) => String(c).trim())) {
      const row = rows.find((r) => r.code === code);
      if (row) row.inactive = true;
      else problems.push(`${file.id}: marks ${code} inactive, which is not in the chart`);
    }
    for (const added of (file.add ?? []).map(cleanRow)) {
      const same = rows.some((r) => r.code === added.code && r.name === added.name && r.accountClass === added.accountClass);
      if (!same) rows.push(added); // the first row's inactive flag stands
    }
  }
  problems.push(...checkChartRows(rows));
  if (problems.length) throw new StartingChartError(problems);
  return rows;
}

/**
 * Creates the chart's accounts for one tenant. Rows whose code already exists for the tenant are
 * skipped, so running it again changes nothing. Every account goes through the Account model, so the
 * class-derived fields come from the registry. Writes no journals.
 */
export async function applyStartingChart(opts: {
  tenantId: string;
  createdBy: string;
  rows: ChartRow[];
  session?: ClientSession;
}): Promise<{ created: number; skipped: number }> {
  const problems = checkChartRows(opts.rows);
  if (problems.length) throw new StartingChartError(problems);

  const existingDocs = await Account.find({ tenantId: opts.tenantId }, { code: 1, accountCode: 1 })
    .session(opts.session ?? null)
    .lean<Array<{ code?: string; accountCode?: string }>>();
  const existingCodes = new Set<string>();
  for (const doc of existingDocs) {
    if (doc.code) existingCodes.add(doc.code);
    if (doc.accountCode) existingCodes.add(doc.accountCode);
  }

  const cleaned = opts.rows.map(cleanRow);
  const toCreate: Array<Record<string, unknown>> = [];
  let skipped = 0;
  for (const row of cleaned) {
    if (existingCodes.has(row.code)) {
      skipped++;
      continue;
    }
    const cls = getAccountClass(row.accountClass as AccountClassId);
    toCreate.push({
      tenantId: opts.tenantId,
      // Gate 1 (COA-05b C4/C6): sync both legacy and feature code/name pairs on write.
      code: row.code, // §67.2 names the fields code and name
      accountCode: row.code,
      name: row.name,
      accountName: row.name,
      accountClass: row.accountClass as AccountClassId,
      ...(row.subtype ? { subtype: row.subtype } : {}),
      classSource: "explicit",
      status: row.inactive ? "inactive" : "active",
      isActive: !row.inactive,
      // §67.2: control accounts (AR, AP, bank, tax, suspense...) and accounts only system processes post to
      isSystem: cls.controlRole !== "NONE" || cls.manualPosting === "BLOCKED",
      provenance: { source: "seed" },
      createdBy: opts.createdBy,
    });
  }

  let created = 0;
  if (toCreate.length > 0) {
    try {
      await Account.create(toCreate, opts.session ? { session: opts.session, ordered: true } : undefined);
      created = toCreate.length;
    } catch (error) {
      // A concurrent run created rows first ({tenantId, code} is unique). Inside a transaction the
      // caller's retry handles this instead.
      const code = (error as { code?: number; writeErrors?: unknown[] }).code;
      const isDupRace = code === 11000 || Boolean((error as { writeErrors?: unknown[] }).writeErrors);
      if (!isDupRace || opts.session) throw error;
      for (const doc of toCreate) {
        try {
          await Account.create([doc]);
          created++;
        } catch (inner) {
          if ((inner as { code?: number }).code === 11000) skipped++;
          else throw inner;
        }
      }
    }
  }
  await seedPackAccountRoles(opts.tenantId, { userId: opts.createdBy, session: opts.session });
  return { created, skipped };
}

/** Undoes `applyStartingChart` when creating the company failed: removes only what this owner's seeding wrote. */
export async function removeStartingChart(tenantId: string, createdBy: string) {
  await Account.deleteMany({ tenantId, createdBy });
  await AccountRole.deleteMany({ tenantId, updatedBy: createdBy });
}

/** Retries idempotent starting-chart seeding on transient failures so org setup never finishes with zero accounts. */
export async function applyStartingChartWithRetry(
  opts: Parameters<typeof applyStartingChart>[0],
  attempts = 2,
): Promise<{ created: number; skipped: number }> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await applyStartingChart(opts);
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw lastErr;
}
