/**
 * Export service (§65.9, EXP-01, D30). A request queues an `export_jobs` row; the runner (after the request, and the
 * scheduler job `export-worker` for anything a dead runner left) claims it under a lease, builds the package,
 * encrypts it (lib/crypto AES-256-GCM) into Azure Blob (`EXPORT_BLOB_SAS_URL`) or GridFS (`export_blobs`) and marks
 * it done with a 24-hour expiry. Downloads need the signed token the job's GET returns (HMAC over job id + expiry)
 * and a session of the same tenant. Creating and downloading are both written to the activity log. A full tenant
 * export is a checkpoint for the owner role: only the workspace owner or master-admin may request it.
 */
import mongoose from "mongoose";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import ActivityLog from "@/models/admin/ActivityLog";
import Organization from "@/models/admin/Organization";
import ExportJob, { EXPORT_KINDS, type ExportKind, type IExportJob } from "@/models/admin/ExportJob";
import { decryptBuffer, encryptBuffer } from "@/lib/crypto";
import { azureBlobBackend } from "@/lib/migration/v2/fileStore";
import { buildAccountingPack, buildFullTenant, type BuiltPackage } from "./packages";
import { buildQuickbooksPack, buildTallyPack } from "./exitPacks";

export const EXPORT_LINK_TTL_MS = 24 * 3600_000;
export const EXPORT_LEASE_MS = 15 * 60_000;
export const EXPORT_MAX_ATTEMPTS = 3;

export interface ExportActor { tenantId: string; userId: string; role?: string | null; userName?: string | null; userEmail?: string | null }

export class ExportError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = "ExportError";
  }
}

const BUILDERS: Partial<Record<ExportKind, (tenantId: string) => Promise<BuiltPackage>>> = {
  full_tenant: buildFullTenant,
  accounting_pack: buildAccountingPack,
  tally_pack: buildTallyPack,
  quickbooks_pack: buildQuickbooksPack,
};

// ---- encrypted payload store ----
const bucket = () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Database is not connected");
  return new mongoose.mongo.GridFSBucket(db, { bucketName: "export_blobs" });
};

async function putPayload(name: string, plain: Buffer): Promise<{ storage: "azure_blob" | "gridfs"; ref: string; size: number }> {
  const cipher = encryptBuffer(plain);
  const sas = process.env.EXPORT_BLOB_SAS_URL;
  if (sas) return { storage: "azure_blob", ref: await azureBlobBackend(sas).put(`${name}.enc`, Readable.from([cipher])), size: cipher.length };
  const upload = bucket().openUploadStream(`${name}.enc`);
  await pipeline(Readable.from([cipher]), upload);
  return { storage: "gridfs", ref: `gridfs:${upload.id.toString()}`, size: cipher.length };
}

async function getPayload(job: Pick<IExportJob, "storage" | "ref">): Promise<Buffer> {
  const parts: Buffer[] = [];
  let stream: AsyncIterable<Uint8Array>;
  if (job.storage === "gridfs") stream = bucket().openDownloadStream(new mongoose.Types.ObjectId(job.ref!.replace(/^gridfs:/, "")));
  else {
    const sas = process.env.EXPORT_BLOB_SAS_URL;
    if (!sas) throw new Error("EXPORT_BLOB_SAS_URL is not set; this export is in Azure Blob");
    stream = azureBlobBackend(sas).get(job.ref!);
  }
  for await (const c of stream) parts.push(Buffer.from(c));
  return decryptBuffer(Buffer.concat(parts));
}

// ---- signed download token ----
const signingKey = () => {
  const k = process.env.ENCRYPTION_KEY;
  if (!k) throw new Error("ENCRYPTION_KEY is not set");
  return createHmac("sha256", k).update("aupulens-export-download-v1").digest();
};
export function downloadToken(jobId: string, expiresAt: Date): string {
  const exp = expiresAt.getTime();
  return `${exp}.${createHmac("sha256", signingKey()).update(`${jobId}.${exp}`).digest("base64url")}`;
}
export function verifyDownloadToken(jobId: string, token: string, now = Date.now()): boolean {
  const m = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token ?? "");
  if (!m || Number(m[1]) < now) return false;
  const want = Buffer.from(createHmac("sha256", signingKey()).update(`${jobId}.${m[1]}`).digest("base64url"));
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got);
}

async function audit(actor: ExportActor, activity: string, details: string) {
  if (!mongoose.isValidObjectId(actor.userId)) return;
  await ActivityLog.create({ tenantId: actor.tenantId, userId: actor.userId, userName: actor.userName || "unknown", userEmail: actor.userEmail || "unknown", userRole: actor.role || "unknown", activity, details, timestamp: new Date() });
}

/** Queues an export. Full tenant exports are for the workspace owner (or master-admin) only. */
export async function createExportJob(actor: ExportActor, kind: unknown) {
  if (!(EXPORT_KINDS as readonly unknown[]).includes(kind)) throw new ExportError("BAD_KIND", `kind is one of ${EXPORT_KINDS.join(", ")}.`, 400);
  if (!BUILDERS[kind as ExportKind]) throw new ExportError("NOT_BUILT", `The ${kind} package is not available yet.`, 501);
  if (kind === "full_tenant" && actor.role !== "master-admin") {
    const org = await Organization.findOne({ subdomain: actor.tenantId }).select("ownerUserId").lean<{ ownerUserId?: unknown }>();
    if (!org || String(org.ownerUserId) !== actor.userId) throw new ExportError("OWNER_ONLY", "Only the workspace owner can export the whole workspace.", 403);
  }
  const job = await ExportJob.create({ tenantId: actor.tenantId, kind, requestedBy: actor.userId });
  await audit(actor, "export_requested", `${kind} export ${job._id} requested`);
  return job;
}

/** Claims the next queued job (or a running one whose lease ran out) and builds it. Returns null when none is due. */
export async function runNextExportJob(now = () => new Date()): Promise<(IExportJob & { _id: mongoose.Types.ObjectId }) | null> {
  const job = await ExportJob.findOneAndUpdate(
    { $or: [{ status: "queued" }, { status: "running", leaseUntil: { $lt: now() } }] },
    { $set: { status: "running", leaseUntil: new Date(now().getTime() + EXPORT_LEASE_MS) }, $inc: { attempts: 1 } },
    { sort: { createdAt: 1 }, new: true },
  );
  if (!job) return null;
  const lease = job.leaseUntil;
  try {
    if (job.attempts > EXPORT_MAX_ATTEMPTS) throw new Error(`Gave up after ${EXPORT_MAX_ATTEMPTS} attempts.`);
    const built = await BUILDERS[job.kind]!(job.tenantId);
    const stored = await putPayload(`${job.tenantId}/${job._id}`, built.bytes);
    const finishedAt = now();
    // Only the lease holder finishes the job; a runner that lost its lease leaves the newer one's result.
    return await ExportJob.findOneAndUpdate(
      { _id: job._id, leaseUntil: lease },
      { $set: { status: "done", ...stored, fileName: built.fileName, sha256: createHash("sha256").update(built.bytes).digest("hex"), counts: built.counts, finishedAt, expiresAt: new Date(finishedAt.getTime() + EXPORT_LINK_TTL_MS), leaseUntil: null, error: null } },
      { new: true },
    ).lean();
  } catch (e) {
    const failed = job.attempts >= EXPORT_MAX_ATTEMPTS;
    return ExportJob.findOneAndUpdate(
      { _id: job._id, leaseUntil: lease },
      { $set: { status: failed ? "failed" : "queued", leaseUntil: null, error: e instanceof Error ? e.message : String(e), ...(failed ? { finishedAt: now() } : {}) } },
      { new: true },
    ).lean();
  }
}

/** Runs due jobs until none is left or the budget is spent (scheduler job `export-worker`). */
export async function runExportJobs({ budgetMs = 50_000 } = {}) {
  const until = Date.now() + budgetMs;
  let ran = 0;
  while (Date.now() < until && (await runNextExportJob())) ran += 1;
  return { ran };
}

/** A job as the API shows it: a download URL with a fresh token while the payload has not expired. */
export function publicJob(job: IExportJob & { _id: unknown }) {
  const id = String(job._id);
  const live = job.status === "done" && job.expiresAt && job.expiresAt.getTime() > Date.now();
  return {
    id, kind: job.kind, status: job.status, fileName: job.fileName, size: job.size, sha256: job.sha256, counts: job.counts, error: job.error,
    createdAt: job.createdAt, finishedAt: job.finishedAt, expiresAt: job.expiresAt,
    downloadUrl: live ? `/api/export/v1/jobs/${id}/download?token=${downloadToken(id, job.expiresAt!)}` : null,
  };
}

/** Decrypted payload of a finished job of the actor's tenant, after the token check; logged. */
export async function downloadExport(actor: ExportActor, jobId: string, token: string) {
  if (!mongoose.isValidObjectId(jobId)) throw new ExportError("NOT_FOUND", "Export not found.", 404);
  const job = await ExportJob.findOne({ _id: jobId, tenantId: actor.tenantId }).lean();
  if (!job) throw new ExportError("NOT_FOUND", "Export not found.", 404);
  if (!verifyDownloadToken(String(job._id), token)) throw new ExportError("LINK_INVALID", "This download link is invalid or has expired.", 403);
  if (job.status !== "done" || !job.expiresAt || job.expiresAt.getTime() < Date.now()) throw new ExportError("NOT_READY", "This export is not ready or has expired.", 409);
  const bytes = await getPayload(job);
  await audit(actor, "export_downloaded", `${job.kind} export ${job._id} downloaded`);
  return { fileName: job.fileName ?? `${job.kind}.zip`, bytes };
}
