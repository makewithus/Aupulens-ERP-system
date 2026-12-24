/**
 * Migration validation (§65.5, MIG-07, D26). Runs on staging rows and writes only `migration_staging` issues and
 * the project's validation summary and status: never a business document. Every issue has a rule id, a severity
 * (block | warn) and, where one is possible, a fix proposal. The project moves to `validated` only with zero
 * blockers; a validated project with new blockers goes back to `staging`.
 *
 * Shape rules (MIG-SHAPE-*) run while staging (templates.ts) and adapter issues carry MIG-STAGE-<code>; this
 * module owns the rules in VALIDATION_RULES and replaces only those on each run, so it is idempotent.
 * Totals: template files compare open items with party openings and stock rows with `inventory`-class account
 * openings; Tally compares each bill-wise ledger's bill allocations with its opening and stock items' opening value
 * with the ledgers under Stock-in-Hand (D27). Tax rates on open items and items must be rates of the entity's
 * country pack indirect-tax table in force on the row's date (MIG-REF-TAX).
 */
import mongoose from "mongoose";
import { MigrationFile, MigrationMap, MigrationProject, MigrationStaging, type IMigrationProject, type StagingIssue } from "@/models/admin/MigrationV2";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import TransactionLock from "@/models/finance/TransactionLock";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import { validateGstin } from "@/lib/tax/gstinValidator";
import { normalizeIndianState } from "@/lib/constants/indianStates";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { businessDate } from "@/lib/accounting/reportDate";
import { TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { getPack } from "@/lib/country-packs";
import { builtInRates } from "@/lib/country-packs/rateTables";
import { MigrationProjectError, projectNotFound, transitionProject } from "./projects";
import { TEMPLATES } from "./templates";

export const VALIDATION_RULES = {
  "MIG-FILE-NONE": { severity: "block", title: "The project has no files" },
  "MIG-FILE-FAILED": { severity: "block", title: "A file failed to stage" },
  "MIG-FILE-NOT-STAGED": { severity: "block", title: "A file has not finished staging" },
  "MIG-ID-GSTIN": { severity: "block", title: "GSTIN format, state code or checksum is invalid" },
  "MIG-ID-GSTIN-STATE": { severity: "warn", title: "State differs from the GSTIN's state code" },
  "MIG-ID-PAN": { severity: "block", title: "PAN format is invalid" },
  "MIG-ID-DUP": { severity: "block", title: "Duplicate key within the project" },
  "MIG-ID-EXISTS": { severity: "warn", title: "Already exists in Aupulens" },
  "MIG-REF-ACCOUNT": { severity: "block", title: "Account does not resolve" },
  "MIG-REF-PARTY": { severity: "block", title: "Party does not resolve" },
  "MIG-REF-ITEM": { severity: "block", title: "Item does not resolve" },
  "MIG-REF-WAREHOUSE": { severity: "block", title: "Warehouse does not resolve" },
  "MIG-REF-TAX": { severity: "block", title: "Tax rate is not a rate of the country pack" },
  "MIG-ACC-UNBALANCED": { severity: "block", title: "Voucher does not balance" },
  "MIG-ACC-WINDOW": { severity: "block", title: "Date outside the project window" },
  "MIG-ACC-LOCKED": { severity: "block", title: "Date in a locked period or closed fiscal year" },
  "MIG-ACC-TAX": { severity: "block", title: "Tax differs from rate x base by more than ₹1" },
  "MIG-TOT-PARTY": { severity: "block", title: "Open items differ from the party's balance" },
  "MIG-TOT-STOCK": { severity: "block", title: "Stock value differs from the stock accounts" },
  // Single-entity imports (MIG-13, singleEntity.ts): never staged, so validateProject never writes them.
  "MIG-REF-CLASS": { severity: "block", title: "Account class is not an Aupulens account class" },
  "MIG-ONE-OPENING": { severity: "block", title: "Opening balances load only through a migration project" },
} as const satisfies Record<string, { severity: "block" | "warn"; title: string }>;
export type ValidationRuleId = keyof typeof VALIDATION_RULES;
const OWNED = Object.keys(VALIDATION_RULES);

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAX_TOLERANCE_MINOR = 100;
const WRITE_BATCH = 1000;

export const issue = (ruleId: ValidationRuleId, message: string, path?: string, fixProposal?: StagingIssue["fixProposal"]): StagingIssue => ({
  code: ruleId,
  ruleId,
  severity: VALIDATION_RULES[ruleId].severity,
  message,
  ...(path ? { path } : {}),
  ...(fixProposal ? { fixProposal } : {}),
});

type Row = { _id: mongoose.Types.ObjectId; entityType: string; fields: Record<string, unknown> };
type Pid = mongoose.Types.ObjectId;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));

async function distinct(tenantId: string, projectId: Pid, entityType: string, path: string, unwind: string[] = []): Promise<string[]> {
  const rows = await MigrationStaging.aggregate<{ _id: string }>([
    { $match: { tenantId, projectId, entityType } },
    ...unwind.map((u) => ({ $unwind: `$${u}` })),
    { $group: { _id: `$${path}` } },
  ]);
  return rows.map((r) => str(r._id)).filter(Boolean);
}

async function mapSources(tenantId: string, projectId: Pid, kind: string): Promise<Set<string>> {
  const m = await MigrationMap.findOne({ tenantId, projectId, kind }).sort({ version: -1 }).lean();
  return new Set(((m?.entries ?? []) as Array<{ from?: unknown }>).map((e) => str(e?.from)).filter(Boolean));
}

/** Values of `wanted` that live records of the tenant hold in any of `paths`. */
async function liveHits(model: mongoose.Model<any>, tenantId: string, paths: string[], wanted: string[]): Promise<Set<string>> {
  const hits = new Set<string>();
  for (let i = 0; i < wanted.length; i += 1000) {
    const chunk = wanted.slice(i, i + 1000);
    const docs = await model.find({ tenantId, $or: paths.map((p) => ({ [p]: { $in: chunk } })) }).select(paths.join(" ")).lean<Record<string, unknown>[]>();
    for (const d of docs) for (const p of paths) {
      const v = str(p.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], d));
      if (v) hits.add(v);
    }
  }
  return hits;
}

/** Names referenced by rows, resolved against staging, the project's maps and live records; returns the unresolved test. */
async function resolver(
  tenantId: string,
  projectId: Pid,
  refs: Array<{ entityType: string; path: string; unwind?: string[] }>,
  staged: Set<string>,
  live: Array<{ model: mongoose.Model<any>; paths: string[] }>,
) {
  const all = new Set<string>();
  for (const r of refs) for (const v of await distinct(tenantId, projectId, r.entityType, r.path, r.unwind)) all.add(v);
  const missing = [...all].filter((v) => !staged.has(v));
  const known = new Set(staged);
  for (const l of live) for (const v of await liveHits(l.model, tenantId, l.paths, missing)) known.add(v);
  return (v: unknown) => !str(v) || known.has(str(v));
}

/** Locked-period and closed-year test on a YYYY-MM-DD business date. */
async function lockTest(tenantId: string) {
  const [locks, closed] = await Promise.all([
    TransactionLock.find({ tenantId, isLocked: true, lockedUpToDate: { $ne: null } }).select("module lockedUpToDate").lean(),
    FiscalYearClose.find({ tenantId, status: "closed" }).select("fiscalYear").lean(),
  ]);
  const upTo = new Map<string, string>();
  for (const l of locks) {
    const day = businessDate(l.lockedUpToDate as Date);
    if (day && day > (upTo.get(l.module) ?? "")) upTo.set(l.module, day);
  }
  const closedYears = new Set(closed.map((c) => c.fiscalYear));
  return (date: string, module: string): string | null => {
    const fy = fiscalYearLabel(date);
    if (closedYears.has(fy)) return `fiscal year ${fy} is closed`;
    for (const m of [module, TRANSACTION_LOCK_MODULE.ALL]) {
      const d = upTo.get(m);
      if (d && date <= d) return `${m} transactions are locked up to ${d}`;
    }
    return null;
  };
}

/** Group checks: row id → issues (duplicates, unbalanced CSV vouchers, party totals) and project-level issues. */
async function groupIssues(tenantId: string, projectId: Pid): Promise<{ byRow: Map<string, StagingIssue[]>; project: StagingIssue[] }> {
  const byRow = new Map<string, StagingIssue[]>();
  const add = (id: unknown, i: StagingIssue) => {
    const k = String(id);
    byRow.set(k, [...(byRow.get(k) ?? []), i]);
  };
  const project: StagingIssue[] = [];

  for (const [entityType, t] of Object.entries(TEMPLATES)) {
    if (!t.identity.length) continue;
    const dups = await MigrationStaging.aggregate<{ _id: Record<string, unknown>; ids: Pid[] }>([
      { $match: { tenantId, projectId, entityType } },
      { $group: { _id: Object.fromEntries(t.identity.map((k) => [k, `$fields.${k}`])), ids: { $push: "$_id" }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ]).allowDiskUse(true);
    for (const d of dups) {
      if (t.identity.every((k) => !str(d._id[k]))) continue;
      for (const id of d.ids) add(id, issue("MIG-ID-DUP", `${d.ids.length} ${entityType} rows share ${t.identity.map((k) => `${k} ${str(d._id[k])}`).join(", ")}.`, t.identity.join("+")));
    }
  }

  const unbalanced = await MigrationStaging.aggregate<{ _id: string; total: number; ids: Pid[] }>([
    { $match: { tenantId, projectId, entityType: "journal_line" } },
    { $group: { _id: "$fields.voucherNo", total: { $sum: "$fields.amountMinor" }, ids: { $push: "$_id" } } },
    { $match: { total: { $ne: 0 } } },
  ]).allowDiskUse(true);
  for (const v of unbalanced) for (const id of v.ids) add(id, issue("MIG-ACC-UNBALANCED", `Voucher ${str(v._id)}: debits and credits differ by ${v.total} paise.`, "voucherNo"));

  // Totals: open items per party = the party's opening balance (receivable Dr +, payable Cr -), when open items are loaded.
  if (await MigrationStaging.exists({ tenantId, projectId, entityType: "open_item" })) {
    const open = await MigrationStaging.aggregate<{ _id: { kind: string; party: string }; residual: number }>([
      { $match: { tenantId, projectId, entityType: "open_item" } },
      { $group: { _id: { kind: "$fields.kind", party: "$fields.party" }, residual: { $sum: "$fields.residualMinor" } } },
    ]);
    const sum = new Map(open.map((o) => [`${o._id.kind === "bill" ? "vendor" : "customer"}:${str(o._id.party)}`, (o._id.kind === "bill" ? -1 : 1) * o.residual]));
    const parties = MigrationStaging.find({ tenantId, projectId, entityType: "party" }).select("fields").lean().cursor();
    for await (const p of parties) {
      const key = `${str(p.fields.kind)}:${str(p.fields.code)}`;
      const opening = Number(p.fields.openingMinor) || 0;
      const items = sum.get(key) ?? 0;
      if (opening !== items) {
        add(p._id, issue("MIG-TOT-PARTY", `Open items total ${items} paise; the party's opening balance is ${opening} paise.`, "openingMinor", { field: "openingMinor", value: items, note: "Load the missing open items, or correct the opening balance." }));
      }
    }
  }

  // Totals: stock value = opening balances of `inventory`-class accounts.
  const [stock] = await MigrationStaging.aggregate<{ value: number }>([
    { $match: { tenantId, projectId, entityType: "stock" } },
    { $group: { _id: null, value: { $sum: "$fields.valueMinor" } } },
  ]);
  if (stock) {
    const [acc] = await MigrationStaging.aggregate<{ value: number }>([
      { $match: { tenantId, projectId, entityType: "account", "fields.class": "inventory" } },
      { $group: { _id: null, value: { $sum: "$fields.openingMinor" } } },
    ]);
    if (stock.value !== (acc?.value ?? 0)) {
      project.push(issue("MIG-TOT-STOCK", `Stock rows are worth ${stock.value} paise; inventory-class accounts open at ${acc?.value ?? 0} paise.`));
    }
  }
  // Tally: stock items' opening value = opening of the ledgers under Stock-in-Hand (and its sub-groups).
  const [items] = await MigrationStaging.aggregate<{ value: number }>([
    { $match: { tenantId, projectId, entityType: "stock_item" } },
    { $group: { _id: null, value: { $sum: "$fields.openingValueMinor" } } },
  ]);
  const groups = await MigrationStaging.find({ tenantId, projectId, entityType: "group" }).select("fields.name fields.parent").lean();
  const under = new Set(["Stock-in-Hand"]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const g of groups) {
      if (!under.has(str(g.fields.parent)) || under.has(str(g.fields.name))) continue;
      under.add(str(g.fields.name));
      grew = true;
    }
  }
  const [sih] = await MigrationStaging.aggregate<{ value: number; n: number }>([
    { $match: { tenantId, projectId, entityType: "ledger", "fields.parent": { $in: [...under] } } },
    { $group: { _id: null, value: { $sum: "$fields.openingMinor" }, n: { $sum: 1 } } },
  ]);
  if ((items?.value ?? 0) !== (sih?.value ?? 0) && (items || sih)) {
    project.push(issue("MIG-TOT-STOCK", `Stock items open at ${items?.value ?? 0} paise; Stock-in-Hand ledgers open at ${sih?.value ?? 0} paise.`));
  }
  return { byRow, project };
}

/** Rates (percent) of the pack's first indirect-tax table in force on a day; 0 (nil/exempt) is always allowed. */
async function taxRateTest(tenantId: string) {
  const { pack } = await getPack(tenantId);
  const table = pack.taxEngines.indirect.rateTables[0];
  const cache = new Map<string, Set<number>>();
  return (rate: number, day: string) => {
    if (rate === 0 || !table) return true;
    let rates = cache.get(day);
    if (!rates) {
      rates = new Set<number>();
      for (const r of builtInRates<Record<string, unknown>>(pack.packId, table, day)) {
        const v = Number(r.value.igst ?? r.value.rate);
        if (Number.isFinite(v)) rates.add(v);
      }
      cache.set(day, rates);
    }
    return rates.has(rate);
  };
}

/** GSTIN (format, state, existing customer) and PAN checks of a party row; shared with single-entity imports (MIG-13). */
export function partyIdIssues(f: Record<string, unknown>, existingGstins: Set<string>): StagingIssue[] {
  const out: StagingIssue[] = [];
  const raw = str(f.gstin);
  if (raw) {
    const g = validateGstin(raw);
    if (!g.ok) out.push(issue("MIG-ID-GSTIN", `GSTIN ${raw}: ${g.error}`, "gstin"));
    else {
      if (str(f.state) && normalizeIndianState(str(f.state)) !== g.stateName!.toLowerCase()) {
        out.push(issue("MIG-ID-GSTIN-STATE", `State ${str(f.state)} differs from the GSTIN's state ${g.stateName}.`, "state", { field: "state", value: g.stateName, note: "Use the GSTIN's state." }));
      }
      if (existingGstins.has(g.gstin)) out.push(issue("MIG-ID-EXISTS", `A customer with GSTIN ${g.gstin} already exists.`, "gstin", { note: "Link to the existing customer instead of creating one." }));
    }
  }
  const pan = str(f.pan).toUpperCase();
  if (pan && !PAN_RE.test(pan)) out.push(issue("MIG-ID-PAN", `PAN ${pan} is not 5 letters, 4 digits, 1 letter.`, "pan"));
  return out;
}

export interface ValidationResult {
  status: IMigrationProject["status"];
  blockers: number;
  warnings: number;
  byRule: Record<string, number>;
  projectIssues: StagingIssue[];
}

export async function validateProject(tenantId: string, projectId: string, userId: string): Promise<ValidationResult> {
  if (!mongoose.isValidObjectId(projectId)) throw projectNotFound();
  const project = await MigrationProject.findOne({ _id: projectId, tenantId }).lean();
  if (!project) throw projectNotFound();
  if (project.status !== "staging" && project.status !== "validated") {
    throw new MigrationProjectError(409, "INVALID_TRANSITION", `A ${project.status} project cannot be validated; upload a file to reopen it.`);
  }
  const pid = project._id as Pid;
  const projectIssues: StagingIssue[] = [];

  const files = await MigrationFile.find({ tenantId, projectId: pid }).select("name stage").sort({ _id: 1 }).lean();
  if (!files.length) projectIssues.push(issue("MIG-FILE-NONE", "Upload at least one file."));
  for (const [i, f] of files.entries()) {
    if (f.stage.status === "failed") {
      // Uploaded again under the same name, and the new file replaced every row this one had written.
      if (
        files.slice(i + 1).some((later) => later.name === f.name && later.stage.status === "staged") &&
        !(await MigrationStaging.exists({ tenantId, projectId: pid, "lineage.fileId": f._id }))
      ) continue;
      projectIssues.push(issue("MIG-FILE-FAILED", `${f.name} failed to stage: ${f.stage.error ?? "unknown error"}. Its rows may be partial; upload it again.`, f.name, { note: "Fix the file and upload it again with the same name. If this stays, rows from the failed file remain: start a new project." }));
    } else if (f.stage.status !== "staged") projectIssues.push(issue("MIG-FILE-NOT-STAGED", `${f.name} is still ${f.stage.status}.`, f.name));
  }

  // References: staging (Tally names, template codes) + the project's maps + live records.
  const accounts = new Set([
    ...(await distinct(tenantId, pid, "ledger", "fields.name")),
    ...(await distinct(tenantId, pid, "account", "fields.code")),
    ...(await mapSources(tenantId, pid, "account")),
  ]);
  const parties = new Set([...(await distinct(tenantId, pid, "party", "fields.code")), ...(await distinct(tenantId, pid, "ledger", "fields.name")), ...(await mapSources(tenantId, pid, "party"))]);
  const items = new Set([...(await distinct(tenantId, pid, "item", "fields.code")), ...(await distinct(tenantId, pid, "stock_item", "fields.name")), ...(await mapSources(tenantId, pid, "item"))]);
  // Template stock rows define their warehouses (there is no warehouse template); Tally godowns are masters.
  const godowns = new Set([...(await distinct(tenantId, pid, "godown", "fields.name")), ...(await distinct(tenantId, pid, "stock", "fields.warehouse"))]);
  const M = (m: unknown) => m as mongoose.Model<any>;
  const accountOk = await resolver(tenantId, pid, [{ entityType: "voucher", path: "fields.lines.ledger", unwind: ["fields.lines"] }, { entityType: "journal_line", path: "fields.account" }], accounts, [{ model: M(Account), paths: ["code", "name", "accountName"] }]);
  const partyOk = await resolver(tenantId, pid, [{ entityType: "journal_line", path: "fields.party" }, { entityType: "open_item", path: "fields.party" }], parties, [{ model: M(Customer), paths: ["header.name"] }, { model: M(Vendor), paths: ["name"] }]);
  const itemOk = await resolver(tenantId, pid, [{ entityType: "voucher", path: "fields.inventory.item", unwind: ["fields.inventory"] }, { entityType: "stock", path: "fields.item" }], items, [{ model: M(Product), paths: ["header.default_code", "header.name"] }]);
  const warehouseOk = await resolver(tenantId, pid, [{ entityType: "voucher", path: "fields.inventory.batches.godown", unwind: ["fields.inventory", "fields.inventory.batches"] }, { entityType: "stock", path: "fields.warehouse" }], godowns, [{ model: M(Warehouse), paths: ["warehouseCode", "name"] }]);

  // Identity against existing data (P1 party dedupe): same account code, same customer GSTIN.
  const existingCodes = await liveHits(M(Account), tenantId, ["code"], await distinct(tenantId, pid, "account", "fields.code"));
  const gstins = [...new Set([...(await distinct(tenantId, pid, "party", "fields.gstin")), ...(await distinct(tenantId, pid, "ledger", "fields.gstin"))].map((g) => g.toUpperCase()))];
  const existingGstins = await liveHits(M(Customer), tenantId, ["gstin"], gstins);

  const locked = await lockTest(tenantId);
  const taxRateOk = await taxRateTest(tenantId);
  const today = businessDate(new Date())!;
  const taxRef = (out: StagingIssue[], rate: unknown, day: unknown, path: string) => {
    if (typeof rate === "number" && !taxRateOk(rate, /^\d{4}-\d{2}-\d{2}$/.test(str(day)) ? str(day) : today)) {
      out.push(issue("MIG-REF-TAX", `${rate}% is not a tax rate of this entity's country pack on ${str(day) || today}.`, path, { note: "Correct the rate or map it to a pack rate." }));
    }
  };
  const from = project.window?.from ? project.window.from.toISOString().slice(0, 10) : null;
  const to = project.window?.to ? project.window.to.toISOString().slice(0, 10) : null;
  const historyProject = project.strategy === "history";
  const { byRow, project: totals } = await groupIssues(tenantId, pid);
  projectIssues.push(...totals);

  const dateChecks = (out: StagingIssue[], date: unknown, module: string, history: boolean) => {
    const d = str(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    if ((from && d < from) || (to && d > to)) out.push(issue("MIG-ACC-WINDOW", `${d} is outside the project window ${from ?? "…"} to ${to ?? "…"}.`, "date"));
    const why = history ? null : locked(d, module);
    if (why) out.push(issue("MIG-ACC-LOCKED", `${d}: ${why}. Mark the row as history, or reopen the period first.`, "date", { field: "history", value: true, note: "Load it as history (comparatives only)." }));
  };
  const gstinChecks = (out: StagingIssue[], f: Record<string, unknown>) => void out.push(...partyIdIssues(f, existingGstins));
  const ref = (out: StagingIssue[], ok: (v: unknown) => boolean, v: unknown, ruleId: ValidationRuleId, what: string, path: string) => {
    if (!ok(v)) out.push(issue(ruleId, `${what} "${str(v)}" is neither in this project nor in Aupulens.`, path, { note: `Add the ${what.toLowerCase()} or map it.` }));
  };

  function rowIssues(r: Row): StagingIssue[] {
    const f = r.fields;
    const out: StagingIssue[] = [...(byRow.get(String(r._id)) ?? [])];
    const history = historyProject || f.history === true;
    switch (r.entityType) {
      case "ledger": {
        gstinChecks(out, f);
        const bills = (f.bills ?? []) as Array<{ amountMinor: number }>;
        const billed = bills.reduce((t, b) => t + (Number(b.amountMinor) || 0), 0);
        const opening = Number(f.openingMinor) || 0;
        if (f.billWise === true && (bills.length || opening) && billed !== opening) {
          out.push(issue("MIG-TOT-PARTY", `Bill-wise details total ${billed} paise; the ledger opens at ${opening} paise.`, "bills", { note: "Export bill-wise details again, or add an on-account bill for the difference." }));
        }
        break;
      }
      case "party":
        gstinChecks(out, f);
        break;
      case "item":
        taxRef(out, f.gstRate, null, "gstRate");
        break;
      case "account":
        if (existingCodes.has(str(f.code))) out.push(issue("MIG-ID-EXISTS", `Account code ${str(f.code)} already exists in Aupulens.`, "code", { note: "Map it to the existing account." }));
        break;
      case "voucher": {
        if (f.cancelled === true || f.optional === true) break;
        const lines = (f.lines ?? []) as Array<{ ledger: string; amountMinor: number }>;
        const total = lines.reduce((s, l) => s + (Number(l.amountMinor) || 0), 0);
        if (total !== 0) out.push(issue("MIG-ACC-UNBALANCED", `Debits and credits differ by ${total} paise.`, "lines"));
        dateChecks(out, f.date, TRANSACTION_LOCK_MODULE.ACCOUNTANT, history);
        for (const l of new Set(lines.map((l) => l.ledger))) ref(out, accountOk, l, "MIG-REF-ACCOUNT", "Ledger", "lines");
        for (const inv of (f.inventory ?? []) as Array<{ item: string; batches?: Array<{ godown: string }> }>) {
          ref(out, itemOk, inv.item, "MIG-REF-ITEM", "Item", "inventory");
          for (const b of inv.batches ?? []) ref(out, warehouseOk, b.godown, "MIG-REF-WAREHOUSE", "Godown", "inventory");
        }
        break;
      }
      case "journal_line":
        dateChecks(out, f.date, TRANSACTION_LOCK_MODULE.ACCOUNTANT, history);
        ref(out, accountOk, f.account, "MIG-REF-ACCOUNT", "Account", "account");
        ref(out, partyOk, f.party, "MIG-REF-PARTY", "Party", "party");
        break;
      case "open_item": {
        dateChecks(out, f.date, f.kind === "bill" ? TRANSACTION_LOCK_MODULE.PURCHASES : TRANSACTION_LOCK_MODULE.SALES, history);
        ref(out, partyOk, f.party, "MIG-REF-PARTY", "Party", "party");
        taxRef(out, f.taxRate, f.date, "taxRate");
        if (typeof f.taxableMinor === "number" && typeof f.taxRate === "number" && typeof f.taxMinor === "number") {
          const expected = Math.round((f.taxableMinor * f.taxRate) / 100);
          if (Math.abs(expected - f.taxMinor) > TAX_TOLERANCE_MINOR) {
            out.push(issue("MIG-ACC-TAX", `Tax ${f.taxMinor} paise; ${f.taxRate}% of ${f.taxableMinor} is ${expected} paise.`, "taxMinor", { field: "taxMinor", value: expected, note: "Check the rate or the tax amount." }));
          }
        }
        break;
      }
      case "stock":
        ref(out, itemOk, f.item, "MIG-REF-ITEM", "Item", "item");
        ref(out, warehouseOk, f.warehouse, "MIG-REF-WAREHOUSE", "Warehouse", "warehouse");
        break;
    }
    return out;
  }

  // Replace this module's issues on every row: clear them all, then write the new ones in batches.
  const keepOthers = { $filter: { input: { $ifNull: ["$issues", []] }, cond: { $not: [{ $in: ["$$this.ruleId", OWNED] }] } } };
  const setStatus = { $set: { status: { $cond: [{ $gt: [{ $size: "$issues" }, 0] }, "issues", "staged"] } } };
  await MigrationStaging.updateMany({ tenantId, projectId: pid, "issues.ruleId": { $in: OWNED } }, [{ $set: { issues: keepOthers } }, setStatus]);
  let batch: mongoose.AnyBulkWriteOperation[] = [];
  const flush = async () => {
    if (batch.length) await MigrationStaging.bulkWrite(batch as never, { ordered: false });
    batch = [];
  };
  const cursor = MigrationStaging.find({ tenantId, projectId: pid }).select("entityType fields").lean<Row[]>().cursor({ batchSize: WRITE_BATCH });
  for await (const r of cursor) {
    const found = rowIssues(r as unknown as Row);
    if (!found.length) continue;
    batch.push({ updateOne: { filter: { _id: r._id }, update: [{ $set: { issues: { $concatArrays: [{ $ifNull: ["$issues", []] }, { $literal: found }] } } }, setStatus] } });
    if (batch.length >= WRITE_BATCH) await flush();
  }
  await flush();

  const counts = await MigrationStaging.aggregate<{ _id: { ruleId: string; severity: string }; n: number }>([
    { $match: { tenantId, projectId: pid, status: "issues" } },
    { $unwind: "$issues" },
    { $group: { _id: { ruleId: "$issues.ruleId", severity: "$issues.severity" }, n: { $sum: 1 } } },
  ]);
  const byRule: Record<string, number> = {};
  let blockers = 0;
  let warnings = 0;
  for (const c of [...counts, ...projectIssues.map((i) => ({ _id: { ruleId: i.ruleId!, severity: i.severity! }, n: 1 }))]) {
    byRule[c._id.ruleId] = (byRule[c._id.ruleId] ?? 0) + c.n;
    // An issue without a severity predates rule ids (MIG-03 staging): it blocks.
    if (c._id.severity === "warn") warnings += c.n;
    else blockers += c.n;
  }

  let status: IMigrationProject["status"] = project.status;
  if (blockers === 0 && status === "staging") status = (await transitionProject(tenantId, projectId, "validated", userId)).status;
  else if (blockers > 0 && status === "validated") status = (await transitionProject(tenantId, projectId, "staging", userId)).status;
  await MigrationProject.updateOne({ _id: pid, tenantId }, { $set: { validation: { at: new Date(), blockers, warnings, issues: projectIssues } } });
  return { status, blockers, warnings, byRule, projectIssues };
}
