/**
 * Single-entity imports (§65 MIG-13, D29): the Sales customer, CRM customer and chart-of-accounts imports run one file
 * of one template through the v2 pipeline: header mapping by text (`mapHeader`; a screen's own column picks, then the
 * tenant's saved template map, then key/label/alias), `normalizeRow` (paise, declared dates), the v2 rule ids, and one
 * write per record in its own transaction with its `external_ids` key (connection SINGLE_IMPORT_CONNECTION), built by
 * the same `customerDoc` / `accountDoc` the migration commit uses. So the same file gives the same record from CRM,
 * Sales or /migration/v2 (AC-MIG-13a), and importing it again creates nothing new.
 * Rules: a party or account code missing from the file (or blank on a row) is the name (as a Tally ledger's key is); a code that is not
 * 6 digits gets the next code of the class's block (as the opening loader does); accounts need an Aupulens class
 * (no AccountType path); opening balances are refused here (they need a project's opening journal); vendors load
 * through /migration/v2.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import ExternalId from "@/models/shared/ExternalId";
import type { StagingIssue } from "@/models/admin/MigrationV2";
import type { DateFormat } from "@/lib/parse/date";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { classifyAccountName, SURE } from "@/lib/accounting/classes/classificationRules";
import { TEMPLATES, mapHeader, missingRequired, normalizeRow, type ColumnMapEntry, type HeaderMapping } from "./templates";
import { issue, partyIdIssues } from "./validation";
import { accountDoc, customerDoc } from "./opening";
import { savedColumnMap, StagingInputError } from "./staging";

/** `external_ids` connection of single-entity imports (they have no project): one key space per tenant. */
export const SINGLE_IMPORT_CONNECTION = new mongoose.Types.ObjectId("000000000000000000006d13");

export type SingleEntity = "party" | "account";
export interface SingleImportInput {
  tenantId: string;
  userId: string;
  entityType: SingleEntity;
  header: string[];
  rows: unknown[][];
  /** Header a screen's own column picker chose, by template key; wins over saved maps. */
  columns?: Record<string, string | undefined>;
  /** Values for template keys the file does not carry (e.g. kind: customer). */
  defaults?: Record<string, string>;
  dateFormat?: DateFormat;
  /** An existing record is skipped, or (customers only) has its fields overwritten. */
  onExisting?: "skip" | "overwrite";
  /** Write nothing when any row has a blocker. */
  strict?: boolean;
}
export interface RowIssues { row: number; issues: StagingIssue[] }
export interface SingleImportResult {
  imported: number;
  skipped: number;
  overwritten: number;
  errors: RowIssues[];
  warnings: RowIssues[];
  recordIds: string[];
}

const str = (v: unknown) => (v == null ? "" : String(v).trim());
const block = (ruleId: string, path: string, message: string): StagingIssue => ({ code: ruleId, ruleId, severity: "block", path, message });

export async function importSingleEntity(input: SingleImportInput): Promise<SingleImportResult> {
  const { tenantId, entityType } = input;
  const t = TEMPLATES[entityType];
  const by = new mongoose.Types.ObjectId(mongoose.isValidObjectId(input.userId) ? input.userId : undefined);

  // Mapping: saved template map, then the screen's picks (later entries win in mapHeader), then constants and code = name.
  const picks: ColumnMapEntry[] = Object.entries(input.columns ?? {}).filter(([, h]) => h).map(([key, header]) => ({ entityType, header: header!, key }));
  const saved = [...(await savedColumnMap(tenantId, new mongoose.Types.ObjectId(), entityType)), ...picks];
  const header = input.header.map(str);
  const mapping: HeaderMapping[] = mapHeader(entityType, header, saved);
  const mapped = new Set(mapping.map((m) => m.key));
  const constants = Object.entries(input.defaults ?? {}).filter(([k]) => !mapped.has(k));
  const nameAt = mapping.findIndex((m) => m.key === "name");
  const codeFromName = !mapped.has("code") && nameAt >= 0;
  const codeAt = mapping.findIndex((m) => m.key === "code");
  const full: HeaderMapping[] = [
    ...mapping,
    ...constants.map(([key]) => ({ header: `#${key}`, key, via: "saved" as const })),
    ...(codeFromName ? [{ header: "#code", key: "code", via: "saved" as const }] : []),
  ];
  const missing = missingRequired(entityType, full);
  if (missing.length) throw new StagingInputError("MISSING_COLUMNS", `The file has no column for: ${missing.map((k) => t.columns.find((c) => c.key === k)?.label ?? k).join(", ")}.`);

  // Read and check every row first; nothing is written while a row is being read.
  const read: Array<{ row: number; fields: Record<string, unknown>; issues: StagingIssue[] }> = [];
  const seen = new Map<string, number>();
  input.rows.forEach((raw, i) => {
    const cells = raw.map(str);
    if (cells.every((c) => !c)) return;
    if (codeAt >= 0 && !cells[codeAt] && nameAt >= 0) cells[codeAt] = cells[nameAt] ?? "";
    const row = i + 2; // header is row 1
    const all = [...cells, ...constants.map(([, v]) => v), ...(codeFromName ? [cells[nameAt] ?? ""] : [])];
    const { fields, issues } = normalizeRow(entityType, full, all, input.dateFormat ?? "DD/MM/YYYY");
    const id = t.identity.map((k) => str(fields[k]).toLowerCase()).join("|");
    if (seen.has(id)) issues.push(issue("MIG-ID-DUP", `Same ${t.identity.join(" + ")} as row ${seen.get(id)}.`, t.identity.join("+")));
    else seen.set(id, row);
    if (Number(fields.openingMinor)) issues.push(issue("MIG-ONE-OPENING", "Opening balances load through a migration project (/migration/v2), which posts the opening journal.", "openingMinor"));
    if (entityType === "party") {
      if (fields.kind === "vendor") issues.push(block("MIG-SHAPE-TYPE", "kind", "Vendors load through /migration/v2."));
    } else if (!isAccountClassId(str(fields.class))) {
      const c = classifyAccountName(str(fields.name));
      const proposal = c && c.confidence >= SURE ? c.accountClass : undefined; // COA-20: an unsure guess is not offered
      const problem = str(fields.class) ? `"${str(fields.class)}" is not an Aupulens account class.` : "Account class is required.";
      issues.push(issue("MIG-REF-CLASS", proposal ? `${problem} Suggested from the name: ${proposal}.` : problem, "class", proposal ? { field: "class", value: proposal, note: "Suggested from the account name." } : undefined));
    }
    read.push({ row, fields, issues });
  });

  // Identity against live data: GSTIN (party), the import's own keys, then code or name.
  const gstins = read.map((r) => str(r.fields.gstin).toUpperCase()).filter(Boolean);
  const existingGstins = new Set(gstins.length ? (await Customer.find({ tenantId, gstin: { $in: gstins } }).select("gstin").lean<{ gstin: string }[]>()).map((c) => c.gstin) : []);
  if (entityType === "party") for (const r of read) r.issues.push(...partyIdIssues(r.fields, existingGstins));
  const objectType = entityType === "party" ? "customer" : "account";
  const keyed = new Map((await ExternalId.find({ tenantId, connectionId: SINGLE_IMPORT_CONNECTION, objectType }).select("externalId recordId").lean()).map((x) => [x.externalId, String(x.recordId)]));
  const accounts = entityType === "account" ? await Account.find({ tenantId }).select("code accountCode name accountName").lean<Array<{ _id: unknown; code?: string; accountCode?: string; name?: string; accountName?: string }>>() : [];
  const used = new Set(accounts.flatMap((a) => [a.code, a.accountCode].filter(Boolean) as string[]));

  const result: SingleImportResult = { imported: 0, skipped: 0, overwritten: 0, errors: [], warnings: [], recordIds: [] };
  const blocked = (r: { issues: StagingIssue[] }) => r.issues.some((x) => x.severity !== "warn");
  if (input.strict && read.some(blocked)) {
    result.errors = read.filter(blocked).map(({ row, issues }) => ({ row, issues }));
    return result;
  }
  for (const { row, fields, issues } of read) {
    if (blocked({ issues })) {
      result.errors.push({ row, issues });
      continue;
    }
    if (issues.length) result.warnings.push({ row, issues });
    const key = str(fields.code);
    try {
      if (entityType === "party") {
        const party = {
          key, name: str(fields.name), kind: "customer" as const, gstin: str(fields.gstin).toUpperCase() || null,
          details: Object.fromEntries((["pan", "state", "companyName", "email", "phone", "mobile", "street", "city", "zip"] as const).map((k) => [k, str(fields[k])]).filter(([, v]) => v)),
        };
        const doc = customerDoc(tenantId, by, party, `import:${key}`);
        const existing = keyed.get(key) ?? (await Customer.findOne({ tenantId, $or: [...(party.gstin ? [{ gstin: party.gstin }] : []), { "header.name": party.name }] }).select("_id").lean<{ _id: unknown }>())?._id;
        if (existing) {
          if (input.onExisting !== "overwrite") result.skipped++;
          else {
            const { tenantId: _t, createdBy: _c, customFields: _f, isActive: _a, ...fieldsOnly } = doc;
            await Customer.updateOne({ _id: existing, tenantId }, { $set: fieldsOnly });
            result.overwritten++;
          }
          result.recordIds.push(String(existing));
          continue;
        }
        result.recordIds.push(await keyedCreate(tenantId, "customer", key, "Customer", Customer, doc));
      } else {
        const name = str(fields.name);
        const live = keyed.get(key) ?? accounts.find((a) => (/^\d{6}$/.test(key) && (a.code === key || a.accountCode === key)) || a.name === name || a.accountName === name)?._id;
        if (live) {
          result.skipped++; // shortcut: accounts are never overwritten here (class/code changes have lifecycle rules); edit them on the account screen.
          result.recordIds.push(String(live));
          continue;
        }
        const classId = str(fields.class);
        const blocks = getAccountClass(classId)!.codeBlocks;
        let code = key;
        if (/^\d{6}$/.test(code) && blocks.length && !blocks.includes(code.slice(0, 2))) {
          result.errors.push({ row, issues: [block("MIG-SHAPE-TYPE", "code", `Account code ${code} must start with ${blocks.join(" or ")} for class ${classId}.`)] });
          continue;
        }
        if (!/^\d{6}$/.test(code)) {
          if (!blocks.length) {
            result.errors.push({ row, issues: [block("MIG-SHAPE-TYPE", "code", `Class ${classId} has no code block: give a 6-digit code.`)] });
            continue;
          }
          let next = Number(`${blocks[0]}0001`);
          for (const c of used) if (c.startsWith(blocks[0]) && /^\d{6}$/.test(c)) next = Math.max(next, Number(c) + 1);
          code = String(next);
        }
        used.add(code);
        result.recordIds.push(await keyedCreate(tenantId, "account", key, "Account", Account, accountDoc(tenantId, { code, name, classId, description: str(fields.description) || null })));
      }
      result.imported++;
    } catch (e) {
      result.errors.push({ row, issues: [block("MIG-STAGE-WRITE", "", e instanceof Error ? e.message : String(e))] });
    }
  }
  return result;
}

/** One record and its `external_ids` key in one transaction (the v2 commit's rule, §65.6). */
async function keyedCreate(tenantId: string, objectType: string, externalId: string, model: string, M: unknown, doc: object) {
  return runFinancialTransaction(async (tx) => {
    const [rec] = await (M as mongoose.Model<object>).create([doc], { session: tx?.session });
    await ExternalId.create([{ tenantId, connectionId: SINGLE_IMPORT_CONNECTION, objectType, externalId, model, recordId: rec._id }], { session: tx?.session });
    return String(rec._id);
  });
}

/** Flat error lines for the old screens' `errors: string[]`. */
export const errorLines = (r: SingleImportResult) => r.errors.flatMap((e) => e.issues.map((i) => `Row ${e.row}: ${i.message}`));
