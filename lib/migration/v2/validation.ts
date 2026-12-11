/**
 * Migration validation (§65.5, MIG-07, D26). Runs on staging rows and writes only `migration_staging` issues and
 * the project's validation summary and status: never a business document. Every issue has a rule id, a severity
 * (block | warn) and, where one is possible, a fix proposal. The project moves to `validated` only with zero
 * blockers; a validated project with new blockers goes back to `staging`.
 *
 * Shape rules (MIG-SHAPE-*) run while staging (templates.ts) and adapter issues carry MIG-STAGE-<code>; this
 * module owns the rules in VALIDATION_RULES and replaces only those on each run, so it is idempotent.
 * shortcut: totals compare template files only (open items vs party openings, stock rows vs `inventory`-class
 * account openings); Tally bill-wise openings and stock-in-hand need the MIG-08 opening layer.
 * shortcut: tax-code references wait for the MIG-08 tax map; the tax check compares rate x base on open items.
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
  "MIG-ACC-UNBALANCED": { severity: "block", title: "Voucher does not balance" },
  "MIG-ACC-WINDOW": { severity: "block", title: "Date outside the project window" },
  "MIG-ACC-LOCKED": { severity: "block", title: "Date in a locked period or closed fiscal year" },
  "MIG-ACC-TAX": { severity: "block", title: "Tax differs from rate x base by more than ₹1" },
  "MIG-TOT-PARTY": { severity: "block", title: "Open items differ from the party's balance" },
  "MIG-TOT-STOCK": { severity: "block", title: "Stock value differs from the stock accounts" },
} as const satisfies Record<string, { severity: "block" | "warn"; title: string }>;
export type ValidationRuleId = keyof typeof VALIDATION_RULES;
const OWNED = Object.keys(VALIDATION_RULES);

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAX_TOLERANCE_MINOR = 100;
const WRITE_BATCH = 1000;

const issue = (ruleId: ValidationRuleId, message: string, path?: string, fixProposal?: StagingIssue["fixProposal"]): StagingIssue => ({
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
  return { byRow, project };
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

  const files = await MigrationFile.find({ tenantId, projectId: pid }).select("name stage").lean();
  if (!files.length) projectIssues.push(issue("MIG-FILE-NONE", "Upload at least one file."));
  for (const f of files) {
    if (f.stage.status === "failed") {
      projectIssues.push(issue("MIG-FILE-FAILED", `${f.name} failed to stage: ${f.stage.error ?? "unknown error"}. Its rows may be partial; upload it again.`, f.name, { note: "Fix the file and upload it again." }));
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
  const godowns = new Set(await distinct(tenantId, pid, "godown", "fields.name"));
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
  const gstinChecks = (out: StagingIssue[], f: Record<string, unknown>) => {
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
  };
  const ref = (out: StagingIssue[], ok: (v: unknown) => boolean, v: unknown, ruleId: ValidationRuleId, what: string, path: string) => {
    if (!ok(v)) out.push(issue(ruleId, `${what} "${str(v)}" is neither in this project nor in Aupulens.`, path, { note: `Add the ${what.toLowerCase()} or map it.` }));
  };

  function rowIssues(r: Row): StagingIssue[] {
    const f = r.fields;
    const out: StagingIssue[] = [...(byRow.get(String(r._id)) ?? [])];
    const history = historyProject || f.history === true;
    switch (r.entityType) {
      case "ledger":
      case "party":
        gstinChecks(out, f);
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
