/**
 * Export packages of §65.9 (EXP-01, D30): `full_tenant` and `accounting_pack`. Each builder returns the ZIP bytes,
 * its file name and record counts; jobs.ts encrypts and stores them. Server only.
 * shortcut: packages are assembled in memory (adm-zip); stream them to Blob part by part when a tenant's export
 * outgrows the job's memory.
 */
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";
import mongoose from "mongoose";
import { createHash } from "node:crypto";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import TransactionLock from "@/models/finance/TransactionLock";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { fixedAssets, journalLines, openItems, rupees2, trialBalance, type JournalLineRow } from "./tenantData";
import { portableRecords } from "./portable";
import { FULL_TENANT_FORMAT, FULL_TENANT_SCHEMA_VERSION, PORTABLE_FILE } from "./format";

export interface BuiltPackage { fileName: string; bytes: Buffer; counts: Record<string, number> }

/** Collections never exported: encrypted secrets and bodies, the export store itself, file chunks. */
const EXCLUDED_COLLECTIONS = new Set(["connect_vault_secrets", "raw_event_bodies", "export_jobs", "sessions", "verification_tokens"]);
/** Keys dropped from every exported document (credentials and one-time tokens). */
const SECRET_KEY = /^(password|passwordHash|hashedPassword|secret|clientSecret|apiKey|accessToken|refreshToken|webhookSecret|resetToken|resetPasswordToken|otp|mfaSecret|totpSecret)$/i;

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const day = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** One CSV cell. Text that a spreadsheet would run as a formula gets a leading quote; numbers stay numbers. */
export function csvCell(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "number") return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const csv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

/** A JSON Schema of a mongoose schema as its documents are written (relaxed Extended JSON: `$oid`, `$date`). */
function jsonSchema(schema: mongoose.Schema) {
  const root = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} as Record<string, any> };
  const typeOf = (instance: string): Record<string, unknown> => {
    switch (instance) {
      case "String": return { type: "string" };
      case "Number": return { type: "number" };
      case "Boolean": return { type: "boolean" };
      case "Date": return { type: "object", required: ["$date"] };
      case "ObjectId": case "ObjectID": return { type: "object", required: ["$oid"] };
      case "Array": return { type: "array" };
      case "Decimal128": return { type: "object", required: ["$numberDecimal"] };
      default: return {};
    }
  };
  schema.eachPath((p, t) => {
    const parts = p.split(".");
    let node = root as { properties: Record<string, any> };
    for (const part of parts.slice(0, -1)) node = node.properties[part] ??= { type: "object", properties: {} };
    node.properties[parts[parts.length - 1]] = typeOf((t as unknown as { instance: string }).instance);
  });
  return root;
}

/**
 * Every collection holding documents of the tenant (`tenantId` field) as JSON Lines, the portable layer for §65 v2,
 * JSON Schemas of the collections whose models are loaded, and `manifest.json` (schema version, counts, SHA-256).
 */
export async function buildFullTenant(tenantId: string, now = new Date()): Promise<BuiltPackage> {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Database is not connected");
  const { EJSON } = mongoose.mongo.BSON;
  const zip = new AdmZip();
  const files: Array<{ path: string; records: number; bytes: number; sha256: string }> = [];
  const counts: Record<string, number> = {};
  const add = (path: string, body: string, records: number) => {
    const b = Buffer.from(body, "utf8");
    zip.addFile(path, b);
    files.push({ path, records, bytes: b.length, sha256: sha(b) });
  };
  const replacer = (k: string, v: unknown) => (SECRET_KEY.test(k) ? undefined : v);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  const exported: string[] = [];
  for (const name of names) {
    if (EXCLUDED_COLLECTIONS.has(name) || name.startsWith("system.") || /\.(files|chunks)$/.test(name)) continue;
    const lines: string[] = [];
    for await (const doc of db.collection(name).find({ tenantId })) lines.push(EJSON.stringify(doc, replacer as never, undefined, { relaxed: true }));
    if (!lines.length) continue;
    add(`collections/${name}.jsonl`, lines.join("\n") + "\n", lines.length);
    counts[name] = lines.length;
    exported.push(name);
  }
  const portable = await portableRecords(tenantId, day(now));
  add(PORTABLE_FILE, portable.map((r) => JSON.stringify(r)).join("\n") + "\n", portable.length);
  counts.portable = portable.length;
  const schemas: Record<string, string> = {};
  for (const m of Object.values(mongoose.models)) {
    if (!exported.includes(m.collection.name) || schemas[m.collection.name]) continue;
    const path = `schemas/${m.collection.name}.schema.json`;
    add(path, JSON.stringify({ title: m.modelName, ...jsonSchema(m.schema) }, null, 2), 0);
    schemas[m.collection.name] = path;
  }
  const manifest = {
    format: FULL_TENANT_FORMAT,
    schemaVersion: FULL_TENANT_SCHEMA_VERSION,
    tenantId,
    exportedAt: now.toISOString(),
    asOf: day(now),
    encoding: "JSON Lines, MongoDB Extended JSON (relaxed); money in documents as stored, portable layer in paise",
    collections: exported.map((c) => ({ name: c, file: `collections/${c}.jsonl`, records: counts[c], schema: schemas[c] ?? null })),
    portable: { file: PORTABLE_FILE, records: portable.length, use: "Upload the whole ZIP to /migration/v2 to load it into an empty workspace." },
    files,
  };
  zip.addFile("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2)));
  return { fileName: `aupulens-full-tenant-${tenantId}-${day(now)}.zip`, bytes: zip.toBuffer(), counts };
}

/** Money as two columns: rupees with 2 decimals (text, exact) and integer paise. */
const money = (minor: number) => [rupees2(minor), minor];

/**
 * Accounting pack: COA with classes and statement lines, trial balance, GL detail, journals with lines, open AR and
 * AP, fixed asset register and period states, each as CSV and as a sheet of one XLSX.
 */
export async function buildAccountingPack(tenantId: string, now = new Date()): Promise<BuiltPackage> {
  const [tb, open, assets, locks, years] = await Promise.all([
    trialBalance(tenantId),
    openItems(tenantId),
    fixedAssets(tenantId),
    TransactionLock.find({ tenantId }).lean(),
    FiscalYearClose.find({ tenantId }).sort({ fiscalYear: 1 }).lean(),
  ]);
  const lines: JournalLineRow[] = [];
  for await (const j of journalLines(tenantId)) lines.push(...j.lines);
  const sheets: Array<{ name: string; header: string[]; rows: unknown[][] }> = [];
  const M = (label: string) => [`${label} (INR)`, `${label} (paise)`];

  sheets.push({
    name: "coa",
    header: ["Code", "Name", "Class", "Element", "Statement line (Schedule III Div II)", "Active"],
    rows: tb.map((a) => {
      const c = a.accountClass ? getAccountClass(a.accountClass) : undefined;
      return [a.code, a.name, a.accountClass ?? "", c?.element ?? "", c?.statementLines?.IN_DIV2 ?? "", a.isActive ? "Yes" : "No"];
    }),
  });
  sheets.push({
    name: "trial_balance",
    header: ["Code", "Name", "Class", ...M("Debit"), ...M("Credit")],
    rows: tb.filter((a) => a.closingMinor).map((a) => [a.code, a.name, a.accountClass ?? "", ...money(Math.max(a.closingMinor, 0)), ...money(Math.max(-a.closingMinor, 0))]),
  });
  sheets.push({
    name: "journals",
    header: ["Journal", "Date", "Origin", "Reference", "Line", "Account code", "Account name", "Label", ...M("Debit"), ...M("Credit")],
    rows: lines.map((l) => [l.number, l.date, l.origin, l.ref, l.line, l.accountCode, l.accountName, l.label, ...money(l.debitMinor), ...money(l.creditMinor)]),
  });
  const gl = [...lines].sort((a, b) => a.accountCode.localeCompare(b.accountCode) || String(a.date).localeCompare(String(b.date)) || a.number.localeCompare(b.number) || a.line - b.line);
  let running = 0;
  sheets.push({
    name: "gl_detail",
    header: ["Account code", "Account name", "Date", "Journal", "Label", ...M("Debit"), ...M("Credit"), ...M("Balance")],
    rows: gl.map((l, i) => {
      if (i === 0 || gl[i - 1].accountCode !== l.accountCode) running = 0;
      running += l.debitMinor - l.creditMinor;
      return [l.accountCode, l.accountName, l.date, l.number, l.label, ...money(l.debitMinor), ...money(l.creditMinor), ...money(running)];
    }),
  });
  for (const [name, kind] of [["open_ar", "invoice"], ["open_ap", "bill"]] as const) {
    sheets.push({
      name,
      header: ["Party", "Party key", "Document", "Date", "Due date", ...M("Total"), ...M("Tax"), ...M("Amount due")],
      rows: open.filter((o) => o.kind === kind).map((o) => [o.partyName, o.partyKey, o.number, o.date, o.dueDate, ...money(o.totalMinor), ...money(o.taxMinor), ...money(o.residualMinor)]),
    });
  }
  sheets.push({
    name: "fixed_assets",
    header: ["Code", "Name", "Put to use", "Method", "Life (years)", "Asset account", "Accumulated depreciation account", ...M("Cost"), ...M("Accumulated depreciation"), ...M("Net block"), "Status"],
    rows: assets.map((a) => [a.code, a.name, a.putToUse, a.method, a.lifeYears, a.assetAccount, a.accDepAccount, ...money(a.costMinor), ...money(a.accDepMinor), ...money(a.costMinor - a.accDepMinor), a.status]),
  });
  sheets.push({
    name: "period_states",
    header: ["Kind", "Scope", "Locked up to / closed", "State", "Changed at"],
    rows: [
      ...locks.map((l) => {
        const x = l as unknown as Record<string, any>;
        return ["lock", x.module ?? "all", x.lockedUpToDate ? day(new Date(x.lockedUpToDate)) : "", x.isLocked ? "locked" : "unlocked", x.updatedAt ? new Date(x.updatedAt).toISOString() : ""];
      }),
      ...years.map((y) => ["fiscal_year", y.fiscalYear, y.fiscalYear, y.status, (y.reopenedAt ?? y.closedAt)?.toISOString() ?? ""]),
    ],
  });

  const zip = new AdmZip();
  const wb = new ExcelJS.Workbook();
  const counts: Record<string, number> = {};
  for (const s of sheets) {
    zip.addFile(`${s.name}.csv`, Buffer.from(csv(s.header, s.rows), "utf8"));
    const ws = wb.addWorksheet(s.name);
    ws.addRow(s.header).font = { bold: true };
    // Rupee columns are text so 2 decimals stay exact; paise columns are integers.
    for (const r of s.rows) ws.addRow(r.map((v) => (v == null ? "" : v)));
    counts[s.name] = s.rows.length;
  }
  zip.addFile("accounting_pack.xlsx", Buffer.from(await wb.xlsx.writeBuffer()));
  return { fileName: `aupulens-accounting-pack-${tenantId}-${day(now)}.zip`, bytes: zip.toBuffer(), counts };
}
