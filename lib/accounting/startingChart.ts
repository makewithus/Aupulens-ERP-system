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
  /** §67.8 note placement (ROU, OCI). Kept in the pack; written once the account schema has a subtype (COA-02). */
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

/** The India starting chart for the additions onboarding chose, in the order given. */
export function inStartingChart(additions: InCoaAddition[] = []): ChartRow[] {
  return composeChart(IN_COA_PACK.base, additions.map((id) => IN_COA_PACK.additions[id]));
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

  let created = 0;
  let skipped = 0;
  for (const row of opts.rows.map(cleanRow)) {
    const cls = getAccountClass(row.accountClass as AccountClassId);
    const exists = await Account.exists({ tenantId: opts.tenantId, code: row.code }).session(opts.session ?? null);
    if (exists) {
      skipped++;
      continue;
    }
    try {
      await Account.create(
        [{
          tenantId: opts.tenantId,
          code: row.code, // §67.2 names the fields code and name
          name: row.name,
          accountClass: row.accountClass as AccountClassId,
          status: row.inactive ? "inactive" : "active",
          isActive: !row.inactive,
          // §67.2: control accounts (AR, AP, bank, tax, suspense...) and accounts only system processes post to
          isSystem: cls.controlRole !== "NONE" || cls.manualPosting === "BLOCKED",
          provenance: { source: "seed" },
          createdBy: opts.createdBy,
        }],
        { session: opts.session },
      );
      created++;
    } catch (error) {
      // A concurrent run created it first ({tenantId, code} is unique). Inside a transaction the
      // caller's retry handles this instead.
      if ((error as { code?: number }).code === 11000 && !opts.session) skipped++;
      else throw error;
    }
  }
  return { created, skipped };
}
