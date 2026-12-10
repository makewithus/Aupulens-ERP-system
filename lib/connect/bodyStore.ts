/**
 * Raw body store (INT-02, §64.5 `bodyRef`, D18). Bodies are encrypted with lib/crypto (AES-256-GCM) before they
 * leave the process and are write-once per (tenant, connection, sha256). With `CONNECT_RAW_BODY_BLOB_SAS_URL`
 * (a container SAS URL, Azure India region) bodies go to Azure Blob over its REST API; without it they go to
 * the `raw_event_bodies` collection. Retention by country pack (India 8 years) is applied later on the store.
 * Server only.
 */
import { encrypt, decrypt } from "@/lib/crypto";
import RawEventBody from "@/models/shared/RawEventBody";

export type BodyKey = { tenantId: string; connectionId: string; digest: string };
export interface BodyStore {
  kind: "azure_blob" | "mongo";
  /** Stores the body once and returns its ref; storing the same body again returns the same ref. */
  put(key: BodyKey, body: string): Promise<string>;
  get(tenantId: string, ref: string): Promise<string>;
}

const SAFE = /^[A-Za-z0-9_-]+$/;
const blobName = (k: BodyKey) => {
  if (![k.tenantId, k.connectionId, k.digest].every((p) => SAFE.test(p))) throw new Error("Unsafe body key");
  return `${k.tenantId}/${k.connectionId}/${k.digest}.enc`;
};

export function azureBlobStore(sasUrl: string, fetchImpl: typeof fetch = fetch): BodyStore {
  const base = new URL(sasUrl);
  const urlFor = (name: string) => {
    const u = new URL(base);
    u.pathname = `${base.pathname.replace(/\/$/, "")}/${name}`;
    return u.toString();
  };
  return {
    kind: "azure_blob",
    async put(key, body) {
      const name = blobName(key);
      const res = await fetchImpl(urlFor(name), {
        method: "PUT",
        headers: { "x-ms-blob-type": "BlockBlob", "x-ms-version": "2023-11-03", "If-None-Match": "*", "Content-Type": "application/octet-stream" },
        body: encrypt(body),
      });
      // 409 BlobAlreadyExists: the same body (same sha256) is already stored; blobs are never overwritten.
      if (res.status !== 201 && res.status !== 409) throw new Error(`Body store write failed (${res.status})`);
      return `blob:${name}`;
    },
    async get(tenantId, ref) {
      const name = ref.replace(/^blob:/, "");
      if (!ref.startsWith("blob:") || !name.startsWith(`${tenantId}/`)) throw new Error("Body ref belongs to another workspace");
      const res = await fetchImpl(urlFor(name), { method: "GET", headers: { "x-ms-version": "2023-11-03" } });
      if (!res.ok) throw new Error(`Body store read failed (${res.status})`);
      return decrypt(await res.text());
    },
  };
}

export const mongoBodyStore: BodyStore = {
  kind: "mongo",
  async put(key, body) {
    blobName(key);
    try {
      await RawEventBody.create({ ...key, cipher: encrypt(body), size: Buffer.byteLength(body) });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
    }
    return `mongo:${key.connectionId}/${key.digest}`;
  },
  async get(tenantId, ref) {
    const [connectionId, digest] = ref.replace(/^mongo:/, "").split("/");
    const doc = await RawEventBody.findOne({ tenantId, connectionId, digest }).lean();
    if (!ref.startsWith("mongo:") || !doc) throw new Error("Body not found");
    return decrypt(doc.cipher);
  },
};

export function bodyStore(): BodyStore {
  const sas = process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
  return sas ? azureBlobStore(sas) : mongoBodyStore;
}
