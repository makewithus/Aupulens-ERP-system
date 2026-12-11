/**
 * Migration file store (§65.8 `migration_files`, MIG-03, D25). A file is streamed once into storage while its
 * sha256, size and encoding are taken; nothing holds the whole file in memory. With
 * `MIGRATION_FILE_BLOB_SAS_URL` (a container SAS URL) files go to Azure Blob as 4 MB blocks (Put Block + Put
 * Block List, REST, no SDK); without it they go to the `migration_file_blobs` GridFS bucket. Server only.
 * shortcut: uploads stream through our route, so Vercel's request body limit applies there; the §65.8
 * direct-to-Blob signed upload (2 GB) needs per-blob SAS signing and comes with the migration screen (MIG-12).
 */
import { createHash, randomUUID } from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import mongoose from "mongoose";

export const MIGRATION_FILE_MAX_BYTES = 2 * 1024 ** 3;
const BLOCK_BYTES = 4 * 1024 * 1024;
export const HEAD_BYTES = 4096;

export type FileEncoding = "utf-8" | "utf-16le" | "utf-16be";

export class MigrationFileTooLargeError extends Error {
  constructor() {
    super(`A migration file may be at most ${MIGRATION_FILE_MAX_BYTES / 1024 ** 3} GB.`);
    this.name = "MigrationFileTooLargeError";
  }
}

/** BOM first; without one, the zero byte next to the first "<" tells UTF-16 apart (Tally saves UTF-16 LE). */
export function detectEncoding(head: Uint8Array): FileEncoding {
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return "utf-8";
  if (head.length > 1 && head[0] !== 0 && head[1] === 0) return "utf-16le";
  if (head.length > 1 && head[0] === 0 && head[1] !== 0) return "utf-16be";
  return "utf-8";
}

/** Bytes to text chunks; the BOM is dropped and a character split across chunks is kept whole. */
export async function* decodeChunks(bytes: AsyncIterable<Uint8Array>, encoding: FileEncoding): AsyncGenerator<string> {
  const decoder = new TextDecoder(encoding, { fatal: true });
  for await (const chunk of bytes) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

export interface StoredFile {
  storage: "azure_blob" | "gridfs";
  ref: string;
  sha256: string;
  size: number;
  encoding: FileEncoding;
}

interface Backend {
  kind: StoredFile["storage"];
  put(name: string, body: AsyncIterable<Buffer>): Promise<string>;
  get(ref: string): AsyncIterable<Uint8Array>;
}

const SAFE = /^[A-Za-z0-9_-]+$/;

export function azureBlobBackend(sasUrl: string, fetchImpl: typeof fetch = fetch): Backend {
  const base = new URL(sasUrl);
  const urlFor = (name: string, query: Record<string, string> = {}) => {
    const u = new URL(base);
    u.pathname = `${base.pathname.replace(/\/$/, "")}/${name}`;
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return u.toString();
  };
  const ok = async (res: Response, what: string) => {
    if (!res.ok) throw new Error(`Migration file store ${what} failed (${res.status})`);
    return res;
  };
  return {
    kind: "azure_blob",
    async put(name, body) {
      const ids: string[] = [];
      let pending: Buffer[] = [];
      let pendingLen = 0;
      const flush = async () => {
        const id = Buffer.from(String(ids.length).padStart(6, "0")).toString("base64");
        await ok(await fetchImpl(urlFor(name, { comp: "block", blockid: id }), { method: "PUT", headers: { "x-ms-version": "2023-11-03" }, body: Buffer.concat(pending) }), "block write");
        ids.push(id);
        pending = [];
        pendingLen = 0;
      };
      for await (const chunk of body) {
        pending.push(chunk);
        pendingLen += chunk.length;
        if (pendingLen >= BLOCK_BYTES) await flush();
      }
      if (pendingLen || !ids.length) await flush();
      const list = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join("")}</BlockList>`;
      await ok(await fetchImpl(urlFor(name, { comp: "blocklist" }), { method: "PUT", headers: { "x-ms-version": "2023-11-03", "If-None-Match": "*" }, body: list }), "block list");
      return `blob:${name}`;
    },
    async *get(ref) {
      const res = await ok(await fetchImpl(urlFor(ref.replace(/^blob:/, "")), { method: "GET", headers: { "x-ms-version": "2023-11-03" } }), "read");
      if (!res.body) return;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) yield chunk;
    },
  };
}

const bucket = () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Database is not connected");
  return new mongoose.mongo.GridFSBucket(db, { bucketName: "migration_file_blobs" });
};

export const gridFsBackend: Backend = {
  kind: "gridfs",
  async put(name, body) {
    const upload = bucket().openUploadStream(name);
    await pipeline(Readable.from(body), upload);
    return `gridfs:${upload.id.toString()}`;
  },
  get(ref) {
    return bucket().openDownloadStream(new mongoose.Types.ObjectId(ref.replace(/^gridfs:/, "")));
  },
};

export function migrationFileBackend(): Backend {
  const sas = process.env.MIGRATION_FILE_BLOB_SAS_URL;
  return sas ? azureBlobBackend(sas) : gridFsBackend;
}

/** Streams `body` into the store, computing sha256, size and encoding on the way. */
export async function storeMigrationFile(
  key: { tenantId: string; projectId: string },
  body: AsyncIterable<Uint8Array>,
  backend: Backend = migrationFileBackend(),
): Promise<StoredFile> {
  if (!SAFE.test(key.tenantId) || !SAFE.test(key.projectId)) throw new Error("Unsafe migration file key");
  const hash = createHash("sha256");
  let size = 0;
  let head = Buffer.alloc(0);
  async function* tap(): AsyncGenerator<Buffer> {
    for await (const chunk of body) {
      const b = Buffer.from(chunk);
      size += b.length;
      if (size > MIGRATION_FILE_MAX_BYTES) throw new MigrationFileTooLargeError();
      hash.update(b);
      if (head.length < HEAD_BYTES) head = Buffer.concat([head, b]).subarray(0, HEAD_BYTES);
      yield b;
    }
  }
  const ref = await backend.put(`${key.tenantId}/${key.projectId}/${randomUUID()}`, tap());
  return { storage: backend.kind, ref, sha256: hash.digest("hex"), size, encoding: detectEncoding(head) };
}

/** Bytes of a stored file, streamed. Callers find the ref through the tenant's MigrationFile, never a request. */
export function readMigrationFile(file: { storage: StoredFile["storage"]; ref: string }): AsyncIterable<Uint8Array> {
  if (file.storage === "gridfs") return gridFsBackend.get(file.ref);
  const sas = process.env.MIGRATION_FILE_BLOB_SAS_URL;
  if (!sas) throw new Error("MIGRATION_FILE_BLOB_SAS_URL is not set; this file is in Azure Blob");
  return azureBlobBackend(sas).get(file.ref);
}
