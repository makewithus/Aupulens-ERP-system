/**
 * Aupulens full tenant export as a §65 v2 source (EXP-01, D30). The ZIP's `manifest.json` must name the
 * `aupulens.full_tenant` format and a schema version this build reads, and the portable layer must match the
 * SHA-256 the manifest lists; then each line of `portable/opening.jsonl` (template entity type, source key and
 * fields as `normalizeRow` produces them) is staged unchanged, so the ordinary opening loader imports the export.
 * shortcut: the ZIP is read whole (adm-zip), capped at EXPORT_IMPORT_MAX_BYTES; stream it if exports outgrow that.
 */
import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { FULL_TENANT_FORMAT, FULL_TENANT_SCHEMA_VERSION, PORTABLE_FILE } from "@/lib/export/format";
import { StagingInputError, type BinaryAdapter, type StageRecord } from "./staging";
import { TEMPLATES } from "./templates";

export const EXPORT_IMPORT_MAX_BYTES = 512 * 1024 ** 2;
const PORTABLE_TYPES = new Set(["account", "party", "open_item", "item", "stock", "asset"]);

export const aupulensExportRecords: BinaryAdapter = (bytes) => {
  async function* records(): AsyncGenerator<StageRecord> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const b of bytes) {
      size += b.length;
      if (size > EXPORT_IMPORT_MAX_BYTES) throw new StagingInputError("EXPORT_TOO_LARGE", `An export may be at most ${EXPORT_IMPORT_MAX_BYTES / 1024 ** 2} MB here.`);
      parts.push(Buffer.from(b));
    }
    let zip: AdmZip;
    try {
      zip = new AdmZip(Buffer.concat(parts));
    } catch {
      throw new StagingInputError("EXPORT_CORRUPT", "The file is not a readable ZIP.");
    }
    const manifestEntry = zip.getEntry("manifest.json");
    const manifest = manifestEntry ? (JSON.parse(manifestEntry.getData().toString("utf8")) as { format?: string; schemaVersion?: number; files?: Array<{ path: string; sha256: string }> }) : null;
    if (manifest?.format !== FULL_TENANT_FORMAT) throw new StagingInputError("NOT_AN_EXPORT", "This ZIP is not an Aupulens full workspace export (manifest.json missing).");
    if (!(Number(manifest.schemaVersion) >= 1 && Number(manifest.schemaVersion) <= FULL_TENANT_SCHEMA_VERSION)) {
      throw new StagingInputError("EXPORT_VERSION", `Export schema version ${manifest.schemaVersion} is not supported (up to ${FULL_TENANT_SCHEMA_VERSION}).`);
    }
    const data = zip.getEntry(PORTABLE_FILE)?.getData();
    const listed = manifest.files?.find((f) => f.path === PORTABLE_FILE)?.sha256;
    if (!data || !listed || createHash("sha256").update(data).digest("hex") !== listed) throw new StagingInputError("EXPORT_CORRUPT", `${PORTABLE_FILE} is missing or does not match the manifest's SHA-256.`);
    let row = 0;
    for (const line of data.toString("utf8").split("\n")) {
      row += 1;
      if (!line.trim()) continue;
      const r = JSON.parse(line) as { entityType?: string; sourceKey?: string; fields?: Record<string, unknown> };
      const ok = typeof r.entityType === "string" && PORTABLE_TYPES.has(r.entityType) && TEMPLATES[r.entityType] && typeof r.sourceKey === "string" && r.fields && typeof r.fields === "object";
      if (!ok) throw new StagingInputError("EXPORT_CORRUPT", `${PORTABLE_FILE} line ${row} is not a portable record.`);
      yield { entityType: r.entityType!, sourceKey: r.sourceKey!, fields: r.fields!, raw: r, lineage: { sheet: PORTABLE_FILE, row }, issues: [] };
    }
  }
  return records();
};
