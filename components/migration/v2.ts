/**
 * Migration v2 screen logic (MIG-12, §65): client-safe, no models. The project page shows ONE view at a time,
 * chosen from the project's status and its latest run, so the path from a clean Tally upload to the dry-run report
 * is: projects list → project (upload) → report = 3 screens (AC-MIG-12a, `MIGRATION_V2_SCREENS`).
 */

export const MIGRATION_V2_SCREENS = ["Projects", "Upload and check", "Dry-run report"] as const;

/** Template entity types a CSV/Excel file can hold (kept equal to `TEMPLATES` in lib/migration/v2/templates.ts by test). */
export const TEMPLATE_ENTITY_TYPES = ["account", "party", "item", "open_item", "stock", "journal_line", "asset"] as const;
export const DATE_FORMATS = ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD", "YYYYMMDD"] as const;
export const SOURCE_SYSTEMS = [
  { id: "tally", label: "Tally (XML export)" },
  { id: "excel_csv", label: "Excel / CSV templates" },
  { id: "zoho_books", label: "Zoho Books" },
  { id: "quickbooks_online", label: "QuickBooks Online" },
] as const;

export type ProjectView = "upload" | "issues" | "report" | "commit" | "done";

export interface RunSummary { kind: "dry_run" | "commit"; status: "queued" | "running" | "passed" | "failed" | "error" }

/**
 * The view for a project: before validation (or with blockers) the upload/issues screen; from a dry run on, the
 * report; approved and later, the commit screen (which shows the live report); signed off or rolled back, done.
 */
export function viewFor(status: string, blockers: number, run: RunSummary | null): ProjectView {
  if (status === "signed_off" || status === "rolled_back") return "done";
  if (status === "approved" || status === "committing" || status === "committed") return "commit";
  if (status === "dry_run_passed" || (status === "validated" && run?.kind === "dry_run")) return "report";
  if (status === "validated" || blockers > 0) return "issues";
  return "upload";
}

/** The run is still working: the page polls. */
export const isActive = (run: RunSummary | null | undefined) => run?.status === "queued" || run?.status === "running";

/** Headers the browser sends when it PUTs a file straight to Blob with the signed URL. */
export const DIRECT_UPLOAD_HEADERS = { "x-ms-blob-type": "BlockBlob", "x-ms-version": "2022-11-02" } as const;
