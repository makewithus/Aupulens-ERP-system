/**
 * INT-10 file ingress (§64.3 file, D23): an uploaded bank statement is read (CSV/MT940 text, XLS/XLSX through
 * SheetJS, PDF through Document Intelligence) and must balance to the paisa before anything is written
 * (AC-INT-10a): a refused file answers 422 and stores nothing. Each line is then one `origin: "file"` raw event
 * (body = its ProviderObject, unique per connection = bank account and line), which the INT-03 worker normalizes to
 * `bank.line`. Never normalizes or posts here. Server only.
 */
import crypto from "node:crypto";
import mongoose from "mongoose";
import * as XLSX from "xlsx";
import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import RawEvent from "@/models/shared/RawEvent";
import { getConnectConnector } from "./connectors";
import { statementEvents } from "./connectors/bank_statement";
import { readStatementText, statementFromRows, StatementError, type Statement } from "./connectors/bank_statement/normalize";
import { documentIntelligenceRows, type PdfRows } from "./connectors/bank_statement/pdf";
import { bodyStore } from "./bodyStore";
import { insertNew, type IngressResult } from "./ingress";
import { toProviderObject } from "./sdk";

export const STATEMENT_MAX_BYTES = 10 * 1024 * 1024;

/** First sheet as text cells; a date-formatted number becomes YYYY-MM-DD (never the sheet's US m/d/yy display). */
function sheetRows(buffer: Buffer): string[][] {
  let ws: XLSX.WorkSheet | undefined;
  try {
    const wb = XLSX.read(buffer, { type: "buffer", cellNF: true });
    ws = wb.Sheets[wb.SheetNames[0]];
  } catch {
    throw new StatementError("The file could not be read as an Excel workbook.");
  }
  if (!ws?.["!ref"]) throw new StatementError("The workbook has no sheet.");
  const range = XLSX.utils.decode_range(ws["!ref"]);
  const rows: string[][] = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
      if (!cell) row.push("");
      else if (cell.t === "n") row.push(cell.z && XLSX.SSF.is_date(String(cell.z)) ? XLSX.SSF.format("yyyy-mm-dd", cell.v as number) : String(cell.v));
      else row.push(String(cell.w ?? cell.v ?? ""));
    }
    rows.push(row);
  }
  return rows;
}

export async function readStatementFile(buffer: Buffer, filename: string, pdfRows: PdfRows = documentIntelligenceRows): Promise<Statement> {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "xls" || ext === "xlsx") return statementFromRows(sheetRows(buffer));
  if (ext === "pdf") return statementFromRows(await pdfRows(buffer));
  if (["csv", "txt", "sta", "mt940", "940"].includes(ext)) return readStatementText(buffer.toString("utf8"));
  throw new StatementError("Upload a CSV, XLS/XLSX, MT940 or PDF bank statement.");
}

export async function ingestStatementFile(input: { tenantId: string; connectionId: string; filename: string; buffer: Buffer; pdfRows?: PdfRows }): Promise<IngressResult> {
  if (!mongoose.isValidObjectId(input.connectionId)) return { status: 404, body: { error: "Not found" } };
  if (input.buffer.length > STATEMENT_MAX_BYTES) return { status: 413, body: { error: "The statement is larger than 10 MB." } };
  await connectDB();
  const conn = await Connection.findOne({ _id: input.connectionId, tenantId: input.tenantId }, "tenantId entityId connectorId");
  if (!conn) return { status: 404, body: { error: "Not found" } };
  const connector = getConnectConnector(conn.connectorId);
  if (!connector?.manifest.ingress.file) return { status: 400, body: { error: "This connection does not take statement files." } };

  let statement: Statement;
  try {
    statement = await readStatementFile(input.buffer, input.filename, input.pdfRows);
  } catch (e) {
    if (e instanceof StatementError) return { status: 422, body: { error: "STATEMENT_REJECTED", message: e.message } };
    throw e;
  }

  const tenantId = conn.tenantId;
  const connectionId = String(conn._id);
  const events = statementEvents(statement);
  const known = new Set((await RawEvent.find({ tenantId, connectionId: conn._id, dedupeKey: { $in: events.map((e) => connector.dedupeKey(e)) } }, "dedupeKey").lean<Array<{ dedupeKey: string }>>()).map((r) => r.dedupeKey));
  const now = new Date();
  const docs = [];
  for (const e of events) {
    const dedupeKey = connector.dedupeKey(e);
    if (known.has(dedupeKey)) continue;
    const body = JSON.stringify(toProviderObject(e));
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    const bodyRef = await bodyStore().put({ tenantId, connectionId, digest }, body);
    docs.push({
      tenantId, entityId: conn.entityId, connectionId: conn._id, provider: connector.manifest.id, connectorVersion: connector.manifest.version, dedupeKey,
      providerEventId: null, eventType: e.type, objectType: e.objectType, objectId: e.objectId, receivedAt: now, origin: "file",
      signature: { verdict: "valid" }, // an authenticated upload of a statement that balanced
      headers: {}, bodyRef, bodyDigest: digest, status: "received", attempts: 0, nextAttemptAt: now, lastError: null, canonicalIds: [],
    });
  }
  const stored = docs.length ? await insertNew(docs) : 0;
  if (stored) await Connection.updateOne({ _id: conn._id, tenantId }, { $set: { lastEventAt: now } });
  return {
    status: 200,
    body: { received: true, format: statement.format, lines: events.length, stored, duplicates: events.length - stored, openingMinor: statement.openingMinor, closingMinor: statement.closingMinor },
  };
}
