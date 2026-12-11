/**
 * Migration v2 staging (§65.4 / §65.8, MIG-03, D25). A file is streamed into the store, then read back as a
 * stream, decoded, turned into staging records by its source adapter and written in batches of 1,000 with
 * upserts on (tenantId, projectId, entityType, sourceKey). Memory is bounded by one batch whatever the file size,
 * and there is no row cap. Staging the same file again changes nothing: source keys are stable.
 * shortcut: staging runs inside the upload request (route maxDuration 300 s); it moves to the §64.8 worker with
 * the MIG-09/10 runs (`migration_runs`).
 */
import mongoose from "mongoose";
import * as XLSX from "xlsx";
import { CsvStream } from "@/lib/parse/csv";
import { isDateFormat, type DateFormat } from "@/lib/parse/date";
import { MigrationFile, MigrationMap, MigrationStaging, type IMigrationFile, type StagingIssue } from "@/models/admin/MigrationV2";
import { decodeChunks, detectEncoding, DIRECT_BLOB_RE, HEAD_BYTES, measureStoredFile, readMigrationFile, storeMigrationFile, type StoredFile } from "./fileStore";
import { openForStaging } from "./projects";
import { tallyRecords } from "./tally";
import { mapHeader, normalizeRow, TEMPLATES, type ColumnMapEntry, type HeaderMapping } from "./templates";

export const STAGING_BATCH = 1000;
const ENTITY_TYPE_RE = /^[a-z][a-z_]{0,39}$/;

export interface StageRecord {
  entityType: string;
  sourceKey: string;
  fields: Record<string, unknown>;
  raw: unknown;
  lineage: { sheet?: string; row?: number; xpath?: string };
  issues: StagingIssue[];
}

export interface AdapterContext {
  sha256: string;
  /** Declared for one-entity files (CSV/Excel templates). */
  entityType: string | null;
  /** Declared date format of a template file (MIG-06); DD/MM/YYYY when none was declared (§65.4 India default). */
  dateFormat?: DateFormat;
  /** Saved column map entries (project's latest, else the tenant's latest template), applied by header text. */
  columnMap?: ColumnMapEntry[];
  /** Filled by tabular adapters: how the header was mapped. */
  columns?: HeaderMapping[];
}

export type SourceAdapter = (text: AsyncIterable<string>, ctx: AdapterContext) => AsyncIterable<StageRecord>;
/** Excel adapters read bytes, not decoded text. */
export type BinaryAdapter = (bytes: AsyncIterable<Uint8Array>, ctx: AdapterContext) => AsyncIterable<StageRecord>;
export type DetectedSource = IMigrationFile["detectedSource"];

/**
 * Rows of cells to staging records; the first non-empty row is the header. For a template entity type (MIG-06)
 * the header is mapped to template keys and every value normalised (shape issues carry their rule id); any other
 * entity type keeps the header text as field names (MIG-03).
 */
export async function* tableRecords(rows: AsyncIterable<string[]>, ctx: AdapterContext, sheet?: string): AsyncGenerator<StageRecord> {
  if (!ctx.entityType) throw new StagingInputError("ENTITY_TYPE_REQUIRED", "A CSV or Excel file needs the entity type it holds.");
  const entityType = ctx.entityType;
  const template = TEMPLATES[entityType];
  let header: string[] | null = null;
  let mapping: HeaderMapping[] = [];
  let line = 0;
  for await (const cells of rows) {
    line += 1;
    if (cells.every((c) => !c.trim())) continue;
    if (!header) {
      header = cells.map((c) => c.trim());
      if (template) ctx.columns = mapping = mapHeader(entityType, header, ctx.columnMap);
      continue;
    }
    const issues: StagingIssue[] =
      cells.length === header.length ? [] : [{ code: "COLUMN_COUNT", message: `Row has ${cells.length} cells; the header has ${header.length}.` }];
    let fields: Record<string, unknown> = {};
    if (template) {
      const n = normalizeRow(entityType, mapping, cells, ctx.dateFormat ?? "DD/MM/YYYY");
      fields = n.fields;
      issues.push(...n.issues);
    } else header.forEach((h, i) => { if (h) fields[h] = cells[i] ?? ""; });
    // The file's hash keeps keys unique across files and stable when the same file is staged again.
    yield { entityType, sourceKey: `${ctx.sha256.slice(0, 16)}:${line}`, fields, raw: cells, lineage: { ...(sheet ? { sheet } : {}), row: line }, issues };
  }
  if (!header) throw new StagingInputError("EMPTY_FILE", "The file has no header row.");
}

async function* csvRows(text: AsyncIterable<string>): AsyncGenerator<string[]> {
  const csv = new CsvStream();
  for await (const chunk of text) yield* csv.push(chunk);
  yield* csv.end();
}

/** One CSV row per staging record; the first row names the fields. */
export const csvRecords: SourceAdapter = (text, ctx) => tableRecords(csvRows(text), ctx);

/** A spreadsheet cell as the text a CSV would carry. A date cell becomes ISO YYYY-MM-DD (parseDate reads that under
 * any declared format), decoded from its serial so the server's time zone never shifts the day. */
function sheetCellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (cell.t === "n" && cell.z && XLSX.SSF.is_date(String(cell.z))) {
    const d = XLSX.SSF.parse_date_code(cell.v as number);
    return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  }
  if (cell.t === "e") return "";
  return String(cell.v);
}

/** Spreadsheets are read whole (below); a bigger one must come as CSV, which streams. */
export const SPREADSHEET_MAX_BYTES = 50 * 1024 * 1024;

/**
 * .xlsx and .xls, first worksheet only (one template per entity). shortcut: SheetJS reads the workbook into
 * memory, so files are capped at SPREADSHEET_MAX_BYTES; exceljs's stream reader was tried and returns unresolved
 * shared strings when sharedStrings.xml follows the sheet in the zip (its own writer's order). Move to a streaming
 * reader if customers need larger workbooks.
 */
export const spreadsheetRecords: BinaryAdapter = (bytes, ctx) => {
  async function* rows(): AsyncGenerator<string[]> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const b of bytes) {
      size += b.length;
      if (size > SPREADSHEET_MAX_BYTES) throw new StagingInputError("SPREADSHEET_TOO_LARGE", `A spreadsheet may be at most ${SPREADSHEET_MAX_BYTES / 1024 ** 2} MB; save it as CSV.`);
      parts.push(Buffer.from(b));
    }
    const wb = XLSX.read(Buffer.concat(parts), { type: "buffer", cellNF: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws?.["!ref"]) return;
    const range = XLSX.utils.decode_range(ws["!ref"]);
    for (let r = 0; r <= range.e.r; r++) {
      const cells: string[] = [];
      for (let c = 0; c <= range.e.c; c++) cells.push(sheetCellText(ws[XLSX.utils.encode_cell({ r, c })]));
      yield cells;
    }
  }
  return tableRecords(rows(), ctx);
};

export const ADAPTERS: Partial<Record<DetectedSource, SourceAdapter>> = { csv: csvRecords, tally_xml: tallyRecords };
// Loaded on use: aupulensExport.ts imports this module (StagingInputError), so a static import would be a cycle.
async function* aupulensExport(bytes: AsyncIterable<Uint8Array>, ctx: AdapterContext): AsyncGenerator<StageRecord> {
  const { aupulensExportRecords } = await import("./aupulensExport");
  yield* aupulensExportRecords(bytes, ctx);
}
export const BINARY_ADAPTERS: Partial<Record<DetectedSource, BinaryAdapter>> = { xlsx: spreadsheetRecords, xls: spreadsheetRecords, aupulens_export: aupulensExport };
const TABULAR: readonly DetectedSource[] = ["csv", "xlsx", "xls"];

/** Saved column map entries for an entity type: the project's latest column map, else the tenant's latest template. */
export async function savedColumnMap(tenantId: string, projectId: mongoose.Types.ObjectId, entityType: string): Promise<ColumnMapEntry[]> {
  const pick = (m: { entries: unknown[] } | null) => ((m?.entries ?? []) as ColumnMapEntry[]).filter((e) => e?.entityType === entityType);
  const own = pick(await MigrationMap.findOne({ tenantId, projectId, kind: "column" }).sort({ version: -1 }).lean());
  if (own.length) return own;
  return pick(await MigrationMap.findOne({ tenantId, kind: "column", template: true, "entries.entityType": entityType }).sort({ createdAt: -1, version: -1 }).lean());
}

/** Default severity of adapter issues that carry no rule id: SIGN_MISMATCH keeps the flag's side, so it warns. */
const STAGE_RULE: Record<string, string> = { VOUCHER_UNBALANCED: "MIG-ACC-UNBALANCED" };
function withRule(i: StagingIssue): StagingIssue {
  return i.ruleId ? i : { ...i, ruleId: STAGE_RULE[i.code] ?? `MIG-STAGE-${i.code}`, severity: i.severity ?? (i.code === "SIGN_MISMATCH" ? "warn" : "block") };
}

export class StagingInputError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "StagingInputError";
  }
}

export function detectSource(fileName: string, headText: string, head?: Uint8Array): DetectedSource | null {
  // Excel by its container signature (zip for .xlsx, OLE2 for .xls) and extension, before any text decoding.
  if (head && head[0] === 0x50 && head[1] === 0x4b && /\.xlsx$/i.test(fileName)) return "xlsx";
  // EXP-01: an Aupulens full workspace export (ZIP with manifest.json; the adapter checks the manifest).
  if (head && head[0] === 0x50 && head[1] === 0x4b && /\.zip$/i.test(fileName)) return "aupulens_export";
  if (head && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0 && /\.xls$/i.test(fileName)) return "xls";
  if (/<(ENVELOPE|TALLYMESSAGE)\b/i.test(headText)) return "tally_xml";
  if (/\.csv$/i.test(fileName)) return "csv";
  return null;
}

/** Writes records in upsert batches; returns how many were staged and how many carry issues. */
export async function stageRecords(
  key: { tenantId: string; projectId: mongoose.Types.ObjectId; fileId: mongoose.Types.ObjectId },
  records: AsyncIterable<StageRecord>,
): Promise<{ rows: number; withIssues: number }> {
  let rows = 0;
  let withIssues = 0;
  let batch: StageRecord[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await MigrationStaging.bulkWrite(
      batch.map((r) => ({
        updateOne: {
          filter: { tenantId: key.tenantId, projectId: key.projectId, entityType: r.entityType, sourceKey: r.sourceKey },
          update: { $set: { fields: r.fields, raw: r.raw, lineage: { fileId: key.fileId, ...r.lineage }, issues: r.issues.map(withRule), status: r.issues.length ? "issues" : "staged" } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    batch = [];
  };
  for await (const r of records) {
    rows += 1;
    if (r.issues.length) withIssues += 1;
    batch.push(r);
    if (batch.length >= STAGING_BATCH) await flush();
  }
  await flush();
  return { rows, withIssues };
}

/** Streams the stored file through its adapter into `migration_staging` and records the result on the file. */
export async function stageMigrationFile(tenantId: string, fileId: mongoose.Types.ObjectId | string) {
  const file = await MigrationFile.findOne({ _id: fileId, tenantId });
  if (!file) throw new StagingInputError("FILE_NOT_FOUND", "Migration file not found.");
  file.stage = { status: "staging", rows: 0, withIssues: 0, error: null, finishedAt: null };
  await file.save();
  try {
    const ctx: AdapterContext = { sha256: file.sha256, entityType: file.entityType };
    if (file.entityType && TEMPLATES[file.entityType]) {
      ctx.columnMap = await savedColumnMap(tenantId, file.projectId, file.entityType);
      ctx.dateFormat = isDateFormat(file.dateFormat) ? file.dateFormat : undefined;
    }
    const binary = BINARY_ADAPTERS[file.detectedSource];
    const adapter = ADAPTERS[file.detectedSource];
    if (!binary && !adapter) throw new StagingInputError("UNSUPPORTED_SOURCE", `No adapter for ${file.detectedSource}.`);
    const records = binary ? binary(readMigrationFile(file), ctx) : adapter!(decodeChunks(readMigrationFile(file), file.encoding), ctx);
    const result = await stageRecords({ tenantId, projectId: file.projectId, fileId: file._id }, records);
    file.stage = { status: "staged", ...result, error: null, finishedAt: new Date(), ...(ctx.columns ? { columns: ctx.columns } : {}) };
  } catch (e) {
    file.stage = { status: "failed", rows: 0, withIssues: 0, error: e instanceof Error ? e.message : String(e), finishedAt: new Date() };
    await file.save();
    throw e;
  }
  await file.save();
  return file;
}

/** Splits the first bytes off a stream (to detect the source before anything is written) and returns the rest. */
async function peek(body: AsyncIterable<Uint8Array>): Promise<{ head: Buffer; whole: AsyncIterable<Uint8Array> }> {
  const it = body[Symbol.asyncIterator]();
  const first: Uint8Array[] = [];
  let len = 0;
  while (len < HEAD_BYTES) {
    const r = await it.next();
    if (r.done) break;
    first.push(r.value);
    len += r.value.length;
  }
  async function* whole() {
    yield* first;
    for (let r = await it.next(); !r.done; r = await it.next()) yield r.value;
  }
  return { head: Buffer.concat(first).subarray(0, HEAD_BYTES), whole: whole() };
}

/** Upload: check the project and the source, store the file, record it (immutable) and stage it. */
export async function addProjectFile(input: {
  tenantId: string;
  projectId: string;
  userId: string;
  name: string;
  entityType: string | null;
  /** Declared date format for CSV/Excel files (DD/MM/YYYY, MM/DD/YYYY, YYYY-MM-DD, YYYYMMDD). */
  dateFormat?: string | null;
  /** The file itself, streamed into storage and staged now; or `blobName` of a direct upload (MIG-12), staged by the worker. */
  body?: AsyncIterable<Uint8Array>;
  blobName?: string;
}) {
  if (input.dateFormat && !isDateFormat(input.dateFormat)) throw new StagingInputError("BAD_DATE_FORMAT", "dateFormat is one of DD/MM/YYYY, MM/DD/YYYY, YYYY-MM-DD, YYYYMMDD.");
  const project = await openForStaging(input.tenantId, input.projectId, input.userId);
  let direct: StoredFile | null = null;
  let head: Buffer;
  let whole: AsyncIterable<Uint8Array> | null = null;
  if (input.blobName) {
    const m = DIRECT_BLOB_RE.exec(input.blobName);
    if (!m || m[1] !== input.tenantId || m[2] !== String(project._id)) throw new StagingInputError("BAD_BLOB", "That upload does not belong to this project.");
    if (await MigrationFile.exists({ tenantId: input.tenantId, ref: `blob:${input.blobName}` })) throw new StagingInputError("BAD_BLOB", "That upload is already recorded.");
    const measured = await measureStoredFile({ storage: "azure_blob", ref: `blob:${input.blobName}` });
    direct = measured.stored;
    head = measured.head;
  } else {
    if (!input.body) throw new StagingInputError("EMPTY_FILE", "The file is empty.");
    ({ head, whole } = await peek(input.body));
  }
  if (!head.length) throw new StagingInputError("EMPTY_FILE", "The file is empty.");
  const encoding = detectEncoding(head);
  const headText = new TextDecoder(encoding).decode(encoding === "utf-8" ? head : head.subarray(0, head.length & ~1));
  const source = detectSource(input.name, headText, head);
  if (!source || !(ADAPTERS[source] || BINARY_ADAPTERS[source])) throw new StagingInputError("UNSUPPORTED_SOURCE", "Send a Tally XML export, a CSV or Excel (.xlsx, .xls) file, or an Aupulens workspace export (.zip).");
  const tabular = TABULAR.includes(source);
  if (tabular && !ENTITY_TYPE_RE.test(input.entityType ?? "")) {
    throw new StagingInputError("ENTITY_TYPE_REQUIRED", "A CSV or Excel file needs the entity type it holds (lowercase letters and _).");
  }
  const stored = direct ?? (await storeMigrationFile({ tenantId: input.tenantId, projectId: String(project._id) }, whole!));
  const file = await MigrationFile.create({
    tenantId: input.tenantId,
    projectId: project._id,
    name: input.name,
    ...stored,
    detectedSource: source,
    entityType: tabular ? input.entityType : null,
    dateFormat: tabular && input.dateFormat ? input.dateFormat : null,
    uploadedBy: input.userId,
    ...(direct ? { stage: { status: "queued" } } : {}),
  });
  return direct ? file : stageMigrationFile(input.tenantId, file._id);
}
