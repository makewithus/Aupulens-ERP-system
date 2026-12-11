import { DIRECT_UPLOAD_HEADERS } from "./v2";

/** Client calls for the migration v2 screens (MIG-12). */
export async function migrationCall(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(json.message || `Request failed (${res.status})`);
  return json.data;
}

export const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * Uploads one file: straight to Blob with a signed one-blob URL when the server offers one (large files never pass
 * through our route), else streamed to POST .../files. Returns the recorded file.
 */
export async function uploadMigrationFile(projectId: string, file: File, opts: { entityType?: string; dateFormat?: string }) {
  const base = `/api/migration/v2/projects/${projectId}/files`;
  const signed = await migrationCall(`${base}/upload-url`, { method: "POST" });
  if (signed.direct) {
    const put = await fetch(signed.uploadUrl, { method: "PUT", headers: DIRECT_UPLOAD_HEADERS, body: file });
    if (!put.ok) throw new Error(`Upload to storage failed (${put.status})`);
    return migrationCall(`${base}/complete`, jsonInit("POST", { blobName: signed.blobName, name: file.name, ...opts }));
  }
  const q = new URLSearchParams({ name: file.name, ...(opts.entityType ? { entityType: opts.entityType } : {}), ...(opts.dateFormat ? { dateFormat: opts.dateFormat } : {}) });
  return migrationCall(`${base}?${q}`, { method: "POST", body: file });
}
