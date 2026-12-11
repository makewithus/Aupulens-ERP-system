import { describe, expect, it } from "vitest";
import { createHmac } from "crypto";
import { TEMPLATES } from "@/lib/migration/v2/templates";
import { DIRECT_BLOB_RE, signedBlobUploadUrl } from "@/lib/migration/v2/fileStore";
import { isMigrationWorkerPath } from "@/lib/migration/workerAuth";
import { MIGRATION_V2_SCREENS, TEMPLATE_ENTITY_TYPES, viewFor } from "@/components/migration/v2";

describe("MIG-12: migration v2 screen helpers", () => {
  it("offers exactly the server's template entity types", () => {
    expect([...TEMPLATE_ENTITY_TYPES].sort()).toEqual(Object.keys(TEMPLATES).sort());
  });

  it("AC-MIG-12a: the clean path has at most 3 screens and views follow the status", () => {
    expect(MIGRATION_V2_SCREENS.length).toBeLessThanOrEqual(3);
    expect(viewFor("draft", 0, null)).toBe("upload");
    expect(viewFor("staging", 2, null)).toBe("issues");
    expect(viewFor("staging", 0, { kind: "dry_run", status: "failed" })).toBe("upload"); // a new file voids the old report
    expect(viewFor("validated", 0, { kind: "dry_run", status: "queued" })).toBe("report");
    expect(viewFor("dry_run_passed", 0, { kind: "dry_run", status: "passed" })).toBe("report");
    expect(viewFor("committing", 0, { kind: "commit", status: "running" })).toBe("commit");
    expect(viewFor("signed_off", 0, null)).toBe("done");
  });

  it("signs a write-only URL for one new blob under the tenant/project prefix, only with the account key", () => {
    const env = { MIGRATION_FILE_BLOB_SAS_URL: "https://acct.blob.core.windows.net/migration?sv=2022-11-02&sig=container" };
    expect(signedBlobUploadUrl({ tenantId: "t1", projectId: "p1" }, 3_600_000, env)).toBeNull();
    const key = Buffer.from("not-a-real-key").toString("base64");
    const now = Date.UTC(2026, 11, 11, 6, 0, 0);
    const signed = signedBlobUploadUrl({ tenantId: "t1", projectId: "p1" }, 3_600_000, { ...env, MIGRATION_FILE_BLOB_ACCOUNT_KEY: key }, now)!;
    expect(DIRECT_BLOB_RE.exec(signed.blobName)?.slice(1)).toEqual(["t1", "p1"]);
    const url = new URL(signed.uploadUrl);
    expect(url.pathname).toBe(`/migration/${signed.blobName}`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ sp: "cw", sr: "b", spr: "https", sv: "2022-11-02", se: "2026-12-11T07:00:00Z" });
    expect(url.searchParams.has("sig") && !signed.uploadUrl.includes("sig=container")).toBe(true); // never the container SAS
    const toSign = ["cw", "", "2026-12-11T07:00:00Z", `/blob/acct/migration/${signed.blobName}`, "", "", "https", "2022-11-02", "b", "", "", "", "", "", "", ""].join("\n");
    expect(url.searchParams.get("sig")).toBe(createHmac("sha256", Buffer.from(key, "base64")).update(toSign).digest("base64"));
    expect(() => signedBlobUploadUrl({ tenantId: "../x", projectId: "p1" }, 1, { ...env, MIGRATION_FILE_BLOB_ACCOUNT_KEY: key })).toThrow();
  });

  it("lets only the v1 batch worker and the v2 worker through the secret gate", () => {
    expect(isMigrationWorkerPath("/api/migration/v2/worker")).toBe(true);
    expect(isMigrationWorkerPath("/api/migration/batches/abc/worker")).toBe(true);
    expect(isMigrationWorkerPath("/api/migration/v2/projects/abc/commit")).toBe(false);
    expect(isMigrationWorkerPath("/api/migration/v2/worker/x")).toBe(false);
  });
});
