/**
 * Migration v2 staging (§65.4 / §65.8, MIG-03, D25). A file is streamed into the store, then read back as a
 * stream, decoded, turned into staging records by its source adapter and written in batches of 1,000 with
 * upserts on (tenantId, projectId, entityType, sourceKey). Memory is bounded by one batch whatever the file size,
 * and there is no row cap. Staging the same file again changes nothing: source keys are stable.
 * shortcut: staging runs inside the upload request (route maxDuration 300 s); it moves to the §64.8 worker with
 * the MIG-09/10 runs (`migration_runs`).
 */
import type mongoose from "mongoose";
import { CsvStream } from "@/lib/parse/csv";
import { MigrationFile, MigrationStaging, type IMigrationFile, type StagingIssue } from "@/models/admin/MigrationV2";
import { decodeChunks, detectEncoding, HEAD_BYTES, readMigrationFile, storeMigrationFile } from "./fileStore";
import { openForStaging } from "./projects";
import { tallyRecords } from "./tally";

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
  /** Declared for one-entity files (CSV templates). */
  entityType: string | null;
}

export type SourceAdapter = (text: AsyncIterable<string>, ctx: AdapterContext) => AsyncIterable<StageRecord>;
export type DetectedSource = IMigrationFile["detectedSource"];

/** One CSV row per staging record; the first row names the fields. */
export async function* csvRecords(text: AsyncIterable<string>, ctx: AdapterContext): AsyncGenerator<StageRecord> {
  if (!ctx.entityType) throw new StagingInputError("ENTITY_TYPE_REQUIRED", "A CSV file needs the entity type it holds.");
  const csv = new CsvStream();
  let header: string[] | null = null;
  let line = 0;
  const toRecord = (cells: string[]): StageRecord | null => {
    line += 1;
    if (!header) {
      header = cells.map((c) => c.trim());
      return null;
    }
    if (cells.every((c) => !c.trim())) return null;
    const fields: Record<string, string> = {};
    header.forEach((h, i) => { if (h) fields[h] = cells[i] ?? ""; });
    const issues: StagingIssue[] =
      cells.length === header.length ? [] : [{ code: "COLUMN_COUNT", message: `Row has ${cells.length} cells; the header has ${header.length}.` }];
    // The file's hash keeps keys unique across files and stable when the same file is staged again.
    return { entityType: ctx.entityType!, sourceKey: `${ctx.sha256.slice(0, 16)}:${line}`, fields, raw: cells, lineage: { row: line }, issues };
  };
  for await (const chunk of text) {
    for (const cells of csv.push(chunk)) {
      const r = toRecord(cells);
      if (r) yield r;
    }
  }
  for (const cells of csv.end()) {
    const r = toRecord(cells);
    if (r) yield r;
  }
  if (!header) throw new StagingInputError("EMPTY_FILE", "The file has no header row.");
}

export const ADAPTERS: Partial<Record<DetectedSource, SourceAdapter>> = { csv: csvRecords, tally_xml: tallyRecords };

export class StagingInputError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "StagingInputError";
  }
}

export function detectSource(fileName: string, headText: string): DetectedSource | null {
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
          update: { $set: { fields: r.fields, raw: r.raw, lineage: { fileId: key.fileId, ...r.lineage }, issues: r.issues, status: r.issues.length ? "issues" : "staged" } },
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
    const adapter = ADAPTERS[file.detectedSource];
    if (!adapter) throw new StagingInputError("UNSUPPORTED_SOURCE", `No adapter for ${file.detectedSource}.`);
    const records = adapter(decodeChunks(readMigrationFile(file), file.encoding), { sha256: file.sha256, entityType: file.entityType });
    const result = await stageRecords({ tenantId, projectId: file.projectId, fileId: file._id }, records);
    file.stage = { status: "staged", ...result, error: null, finishedAt: new Date() };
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
  body: AsyncIterable<Uint8Array>;
}) {
  const project = await openForStaging(input.tenantId, input.projectId, input.userId);
  const { head, whole } = await peek(input.body);
  if (!head.length) throw new StagingInputError("EMPTY_FILE", "The file is empty.");
  const encoding = detectEncoding(head);
  const headText = new TextDecoder(encoding).decode(encoding === "utf-8" ? head : head.subarray(0, head.length & ~1));
  const source = detectSource(input.name, headText);
  if (!source || !ADAPTERS[source]) throw new StagingInputError("UNSUPPORTED_SOURCE", "Send a Tally XML export or a CSV file.");
  if (source === "csv" && !ENTITY_TYPE_RE.test(input.entityType ?? "")) {
    throw new StagingInputError("ENTITY_TYPE_REQUIRED", "A CSV file needs the entity type it holds (lowercase letters and _).");
  }
  const stored = await storeMigrationFile({ tenantId: input.tenantId, projectId: String(project._id) }, whole);
  const file = await MigrationFile.create({
    tenantId: input.tenantId,
    projectId: project._id,
    name: input.name,
    ...stored,
    detectedSource: source,
    entityType: source === "csv" ? input.entityType : null,
    uploadedBy: input.userId,
  });
  return stageMigrationFile(input.tenantId, file._id);
}
