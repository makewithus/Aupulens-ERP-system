import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import TenantSecuritySettings, {
  type ITenantSecuritySettings,
} from "@/models/security/TenantSecuritySettings";
import PrivacyRequest, { type IPrivacyRequest } from "@/models/security/PrivacyRequest";
import User from "@/models/auth/User";
import { appendAudit, type AuditActor } from "@/lib/audit/chain";
import { decrypt } from "@/lib/crypto";
import { verifyTotpCodeDetailed } from "@/lib/platform/auth/totp";

export class SecurityControlError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SecurityControlError";
  }
}

export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB

const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".msi",
  ".dll",
  ".scr",
  ".vbs",
  ".js",
  ".jar",
  ".com",
  ".pif",
  ".hta",
]);

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".csv",
  ".tsv",
  ".docx",
  ".xlsx",
  ".xls",
  ".xml",
  ".txt",
  ".json",
  ".mt940",
  ".sta",
]);

/**
 * §69.2 CMP-15: Validates upload size, extension, executable signatures (MZ/ELF/shebang),
 * and magic bytes before persisting or forwarding uploaded files.
 */
export function sanitizeUploadFile(input: {
  fileName: string;
  mimeType?: string;
  sizeBytes?: number;
  bytes?: Uint8Array | Buffer;
  maxBytes?: number;
}): { safeName: string; ext: string; sizeBytes: number } {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const rawName = String(input.fileName ?? "").trim();
  const base = rawName.split(/[/\\]/).pop() ?? "";
  const safeName = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 140);
  if (!safeName) {
    throw new SecurityControlError(422, "UNSAFE_UPLOAD", "Uploaded file name is invalid.");
  }
  const dot = safeName.lastIndexOf(".");
  const ext = dot >= 0 ? safeName.slice(dot).toLowerCase() : "";
  if (BLOCKED_UPLOAD_EXTENSIONS.has(ext) || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    throw new SecurityControlError(422, "UNSAFE_UPLOAD", `File type "${ext || "unknown"}" is not permitted.`);
  }
  const size = input.bytes ? input.bytes.byteLength : Number(input.sizeBytes ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new SecurityControlError(422, "UNSAFE_UPLOAD", "Uploaded file is empty.");
  }
  if (size > maxBytes) {
    throw new SecurityControlError(
      413,
      "UPLOAD_TOO_LARGE",
      `File size exceeds limit (${Math.round(maxBytes / (1024 * 1024))} MB).`,
    );
  }
  if (input.bytes && input.bytes.byteLength >= 4) {
    const b0 = input.bytes[0];
    const b1 = input.bytes[1];
    const b2 = input.bytes[2];
    const b3 = input.bytes[3];
    // Reject PE/MZ executables (0x4D 0x5A), ELF binaries, or shell scripts
    if ((b0 === 0x4d && b1 === 0x5a) || (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) || (b0 === 0x23 && b1 === 0x21)) {
      throw new SecurityControlError(422, "UNSAFE_UPLOAD", "Executable binary signatures are rejected.");
    }
    if (ext === ".pdf" && !(b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46)) {
      throw new SecurityControlError(422, "UNSAFE_UPLOAD", "PDF signature check failed.");
    }
  }
  return { safeName, ext, sizeBytes: size };
}

/** CMP-18 route helper: the sanitizer's refusal as a JSON body (both `error` and `message` shapes), or null. */
export function uploadRejection(input: Parameters<typeof sanitizeUploadFile>[0]): {
  status: number;
  body: { success: false; error: string; message: string; code: string };
} | null {
  try {
    sanitizeUploadFile(input);
    return null;
  } catch (err) {
    if (!(err instanceof SecurityControlError)) throw err;
    return { status: err.status, body: { success: false, error: err.message, message: err.message, code: err.code } };
  }
}

export async function getOrDefaultTenantSecuritySettings(
  tenantId: string,
): Promise<ITenantSecuritySettings> {
  const existing = await TenantSecuritySettings.findOne({ tenantId }).lean<ITenantSecuritySettings | null>();
  if (existing) return existing;
  return {
    _id: new mongoose.Types.ObjectId(),
    tenantId,
    mfaPolicy: "optional",
    sessionMinutes: 480,
    ipAllowList: [],
    supportAccessConsent: { granted: false },
    auditRetentionDays: 180,
    booksRetentionYears: 8,
    dataResidency: "IN",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export async function updateTenantSecuritySettings(
  tenantId: string,
  updates: {
    mfaPolicy?: "optional" | "admins_approvers" | "all";
    sessionMinutes?: number;
    ipAllowList?: string[];
    supportAccessConsent?: { granted: boolean; hours?: number; reason?: string };
    auditRetentionDays?: number;
    booksRetentionYears?: number;
  },
  actor: AuditActor,
  meta?: { requestId?: string; ip?: string; userAgent?: string },
): Promise<ITenantSecuritySettings> {
  const before = await getOrDefaultTenantSecuritySettings(tenantId);
  const $set: Record<string, unknown> = { updatedBy: actor.id };

  if (updates.mfaPolicy) $set.mfaPolicy = updates.mfaPolicy;
  if (typeof updates.sessionMinutes === "number" && updates.sessionMinutes >= 15 && updates.sessionMinutes <= 1440) {
    $set.sessionMinutes = Math.floor(updates.sessionMinutes);
  }
  if (Array.isArray(updates.ipAllowList)) {
    $set.ipAllowList = updates.ipAllowList.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
  }
  if (typeof updates.auditRetentionDays === "number" && updates.auditRetentionDays >= 180 && updates.auditRetentionDays <= 3650) {
    $set.auditRetentionDays = Math.floor(updates.auditRetentionDays);
  }
  if (typeof updates.booksRetentionYears === "number" && updates.booksRetentionYears >= 7 && updates.booksRetentionYears <= 20) {
    $set.booksRetentionYears = Math.floor(updates.booksRetentionYears);
  }
  if (updates.supportAccessConsent) {
    const granted = Boolean(updates.supportAccessConsent.granted);
    const hours = Math.min(168, Math.max(1, Number(updates.supportAccessConsent.hours ?? 24)));
    $set.supportAccessConsent = granted
      ? {
          granted: true,
          grantedBy: actor.id,
          grantedAt: new Date(),
          until: new Date(Date.now() + hours * 3_600_000),
          reason: updates.supportAccessConsent.reason?.trim() || "Time-boxed support access granted",
        }
      : { granted: false };
  }

  const doc = await TenantSecuritySettings.findOneAndUpdate(
    { tenantId },
    { $set, $setOnInsert: { tenantId, dataResidency: before.dataResidency } },
    { upsert: true, new: true },
  ).lean<ITenantSecuritySettings>();

  await appendAudit({
    tenantId,
    objectType: "security_settings",
    objectId: doc._id,
    action: "update",
    actor,
    before: { mfaPolicy: before.mfaPolicy, sessionMinutes: before.sessionMinutes, supportAccessGranted: Boolean(before.supportAccessConsent?.granted) },
    after: { mfaPolicy: doc.mfaPolicy, sessionMinutes: doc.sessionMinutes, supportAccessGranted: Boolean(doc.supportAccessConsent?.granted) },
    requestId: meta?.requestId,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return doc;
}

/**
 * §69.2 CMP-16: Break-glass / support access requires explicit active tenant consent.
 * Refuses with 403 SUPPORT_CONSENT_REQUIRED and records an audit event whenever blocked or used.
 */
export async function assertSupportAccessConsent(
  tenantId: string,
  actor: AuditActor,
  meta?: { requestId?: string; ip?: string; userAgent?: string },
): Promise<ITenantSecuritySettings> {
  const settings = await getOrDefaultTenantSecuritySettings(tenantId);
  const c = settings.supportAccessConsent;
  const active = Boolean(c?.granted && (!c.until || new Date(c.until).getTime() > Date.now()));
  const auditObjId = mongoose.isValidObjectId(settings._id) ? settings._id : new mongoose.Types.ObjectId();

  if (!active) {
    await appendAudit({
      tenantId,
      objectType: "support_access",
      objectId: auditObjId,
      action: "denied",
      actor,
      reason: "Support access attempted without active tenant consent (CMP-16)",
      requestId: meta?.requestId,
      ip: meta?.ip,
      userAgent: meta?.userAgent,
    });
    throw new SecurityControlError(
      403,
      "SUPPORT_CONSENT_REQUIRED",
      "Support access requires active tenant consent in Security Settings.",
    );
  }

  await appendAudit({
    tenantId,
    objectType: "support_access",
    objectId: auditObjId,
    action: "viewed",
    actor,
    reason: c?.reason || "Authorized support session",
    requestId: meta?.requestId,
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });
  return settings;
}

/**
 * §69.2 CMP-03: Verifies password against bcrypt/tempToken while enforcing 10-attempt / 15-minute
 * lockout on tenant users, safely tolerating lightweight User mocks in unit tests.
 */
export async function checkAndTrackCredentialAttempt(input: {
  user: Record<string, any>;
  isPasswordValid: boolean;
  onSpike?: (email: string, count: number) => Promise<unknown>;
}): Promise<boolean> {
  const { user, isPasswordValid, onSpike } = input;
  const lockedUntil = user.lockedUntil ? new Date(user.lockedUntil) : null;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    throw new SecurityControlError(
      423,
      "ACCOUNT_LOCKED",
      "Too many failed login attempts. Try again in 15 minutes.",
    );
  }
  const hasDbUpdate = typeof User.findOneAndUpdate === "function" && user._id;
  if (!isPasswordValid) {
    if (hasDbUpdate) {
      // Atomic count (parallel guesses can't share one number); an expired lock starts a fresh window of 10.
      const now = Date.now();
      const expiredLock = Boolean(lockedUntil && lockedUntil.getTime() <= now);
      const updated = await User.findOneAndUpdate(
        { _id: user._id },
        expiredLock
          ? { $set: { failedLoginCount: 1, lockedUntil: null } }
          : { $inc: { failedLoginCount: 1 } },
        { new: true, projection: { failedLoginCount: 1, lockedUntil: 1 } },
      ).lean<{ failedLoginCount?: number; lockedUntil?: Date | null } | null>().catch(() => null);
      const nextFailed = Number(updated?.failedLoginCount ?? Number(user.failedLoginCount ?? 0) + 1);
      if (nextFailed >= 10 && !(updated?.lockedUntil && new Date(updated.lockedUntil).getTime() > now)) {
        await User.updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(now + 15 * 60_000) } }).catch(() => undefined);
      }
      if (nextFailed >= 10 && onSpike && user.email) {
        await onSpike(String(user.email), nextFailed).catch(() => undefined);
      }
    }
    return false;
  }
  if (hasDbUpdate && (user.failedLoginCount || user.lockedUntil)) {
    await User.updateOne(
      { _id: user._id },
      { $set: { failedLoginCount: 0, lockedUntil: null } },
    ).catch(() => undefined);
  }
  return true;
}

/**
 * CMP-06: checks a TOTP (replay-safe: the step is claimed atomically) or a one-time backup code (pulled atomically).
 * Returns true only when this call consumed the code.
 */
export async function consumeUserMfaCode(
  user: { _id: unknown; tenantId?: string; mfaSecretEncrypted?: string; mfaBackupCodeHashes?: string[] },
  rawCode: string,
): Promise<boolean> {
  const code = String(rawCode ?? "").trim();
  if (!code || !user.mfaSecretEncrypted) return false;
  const scope = { _id: user._id, ...(user.tenantId ? { tenantId: user.tenantId } : {}) };
  const check = verifyTotpCodeDetailed(decrypt(user.mfaSecretEncrypted), code);
  if (check.valid && check.matchedStep !== undefined) {
    const res = await User.updateOne(
      { ...scope, $or: [{ lastMfaStep: { $exists: false } }, { lastMfaStep: null }, { lastMfaStep: { $lt: check.matchedStep } }] },
      { $set: { lastMfaStep: check.matchedStep } },
    );
    if (res.modifiedCount === 1) return true;
  }
  for (const hash of user.mfaBackupCodeHashes ?? []) {
    if (await bcrypt.compare(code.toLowerCase(), hash)) {
      const res = await User.updateOne({ ...scope, mfaBackupCodeHashes: hash }, { $pull: { mfaBackupCodeHashes: hash } });
      return res.modifiedCount === 1;
    }
  }
  return false;
}

export async function verifyUserPasswordWithLockout(
  user: Record<string, any>,
  plainPassword: string,
  consumeTempToken?: () => Promise<boolean>,
  onSpike?: (email: string, count: number) => Promise<unknown>,
  /** CMP-06: runs only after a correct password; "missing" asks for the code without counting a failure. */
  secondFactor?: () => Promise<boolean | "missing">,
): Promise<boolean> {
  const lockedUntil = user.lockedUntil ? new Date(user.lockedUntil) : null;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    throw new SecurityControlError(
      423,
      "ACCOUNT_LOCKED",
      "Too many failed login attempts. Try again in 15 minutes.",
    );
  }
  const valid =
    user.tempToken && consumeTempToken && (await consumeTempToken())
      ? true
      : await bcrypt.compare(plainPassword, String(user.password ?? ""));
  if (valid && secondFactor) {
    const factor = await secondFactor();
    if (factor === "missing") {
      throw new SecurityControlError(401, "MFA_REQUIRED", "Enter the code from your authenticator app.");
    }
    return checkAndTrackCredentialAttempt({ user, isPasswordValid: factor, onSpike });
  }
  return checkAndTrackCredentialAttempt({ user, isPasswordValid: valid, onSpike });
}

const APPROVER_ROLES = new Set(["admin", "master-admin", "finance", "accountant"]);

/**
 * §69.2 CMP-03: Enforces mandatory MFA when the tenant's mfaPolicy requires it for the caller's role.
 */
export async function enforceTenantMfaPolicy(userId: string, tenantId: string, role: string): Promise<void> {
  const settings = await getOrDefaultTenantSecuritySettings(tenantId);
  if (settings.mfaPolicy === "optional") return;
  if (settings.mfaPolicy === "admins_approvers" && !APPROVER_ROLES.has(role.toLowerCase())) return;
  if (!mongoose.isValidObjectId(userId)) {
    throw new SecurityControlError(403, "MFA_REQUIRED", "Multi-factor authentication is required by tenant policy.");
  }
  const user = await User.findOne({ _id: userId, tenantId }).select("mfaEnabled").lean<{ mfaEnabled?: boolean } | null>();
  if (!user?.mfaEnabled) {
    throw new SecurityControlError(403, "MFA_REQUIRED", "Enable MFA in Security Settings to perform this action.");
  }
}

export async function createPrivacyRequest(
  tenantId: string,
  input: {
    requestType: IPrivacyRequest["requestType"];
    subjectEmail: string;
    subjectPartyId?: string;
    legalHold?: boolean;
    notes?: string;
  },
  actor: AuditActor,
): Promise<IPrivacyRequest> {
  const doc = await PrivacyRequest.create({
    tenantId,
    requestType: input.requestType,
    subjectEmail: input.subjectEmail.trim().toLowerCase(),
    ...(input.subjectPartyId && mongoose.isValidObjectId(input.subjectPartyId)
      ? { subjectPartyId: new mongoose.Types.ObjectId(input.subjectPartyId) }
      : {}),
    legalHold: Boolean(input.legalHold),
    notes: input.notes?.trim(),
    requestedBy: actor.id,
  });
  await appendAudit({
    tenantId,
    objectType: "privacy_request",
    objectId: doc._id,
    action: "create",
    actor,
    after: { requestType: doc.requestType, legalHold: doc.legalHold },
  });
  return doc.toObject();
}

export async function resolvePrivacyRequest(
  tenantId: string,
  id: string,
  decision: { status: "in_review" | "completed" | "rejected"; resolutionNotes?: string },
  actor: AuditActor,
): Promise<IPrivacyRequest> {
  if (!mongoose.isValidObjectId(id)) {
    throw new SecurityControlError(400, "INVALID_ID", "Invalid privacy request id.");
  }
  const existing = await PrivacyRequest.findOne({ _id: id, tenantId }).lean<IPrivacyRequest | null>();
  if (!existing) throw new SecurityControlError(404, "NOT_FOUND", "Privacy request not found.");
  if (existing.requestType === "erasure" && existing.legalHold && decision.status === "completed") {
    throw new SecurityControlError(409, "LEGAL_HOLD_ACTIVE", "Cannot complete erasure while legal hold is active (CMP-17).");
  }
  const updated = await PrivacyRequest.findOneAndUpdate(
    { _id: id, tenantId },
    {
      $set: {
        status: decision.status,
        ...(decision.resolutionNotes !== undefined ? { resolutionNotes: decision.resolutionNotes } : {}),
        ...(decision.status === "completed" || decision.status === "rejected"
          ? { resolvedBy: actor.id, resolvedAt: new Date() }
          : {}),
      },
    },
    { new: true },
  ).lean<IPrivacyRequest>();
  if (!updated) throw new SecurityControlError(404, "NOT_FOUND", "Privacy request not found.");
  await appendAudit({
    tenantId,
    objectType: "privacy_request",
    objectId: updated._id,
    action: "transition",
    fromState: existing.status,
    toState: updated.status,
    actor,
    reason: decision.resolutionNotes,
  });
  return updated;
}

