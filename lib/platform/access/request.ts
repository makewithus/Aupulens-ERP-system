import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AdminAccessRequest from "@/models/platform/AdminAccessRequest";
import AdminUser from "@/models/platform/AdminUser";
import {
  ADMIN_ACCESS_REQUEST_STATUS,
  ADMIN_ACCESS_REQUEST_STATUS_VALUES,
  ADMIN_ACCESS_SCOPE,
  ADMIN_ACCESS_SCOPE_VALUES,
  ADMIN_CAPABILITY,
  ADMIN_ROLE,
  ENTITY_STATUS,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
  type AdminAccessRequestStatus,
  type AdminAccessScope,
  type AdminRoleType,
} from "@/lib/constants/statuses";
import { AdminActor } from "@/lib/platform/auth/types";
import { hasCapability, requireCapability } from "@/lib/platform/auth/adminRbac";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { assertSupportAccessConsent, SecurityControlError } from "@/lib/security/tenantSecurity";

export class AccessRequestError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "AccessRequestError";
  }
}

const SESSION_HOURS = 4;

/**
 * Source doc §26. `write` scope requires IMPERSONATE_WRITE — checked here,
 * not just left to the approver's judgement, so a SUPPORT_ADMIN/
 * READ_ONLY_ADMIN can never even file a write request (Part 2.7: "not
 * available to SUPPORT_ADMIN or READ_ONLY_ADMIN").
 */
export async function requestOrgAccess(
  actor: AdminActor,
  tenantId: string,
  reason: string,
  requestedScope: AdminAccessScope,
): Promise<string> {
  await requireCapability(actor, ADMIN_CAPABILITY.REQUEST_ORG_ACCESS);
  if (!ADMIN_ACCESS_SCOPE_VALUES.includes(requestedScope)) {
    throw new AccessRequestError("Invalid requestedScope. Must be 'read' or 'write'.", 400);
  }
  const trimmedTenantId = typeof tenantId === "string" ? tenantId.trim().toLowerCase() : "";
  if (!trimmedTenantId) {
    throw new AccessRequestError("A valid organisation tenantId is required.", 400);
  }
  if (!reason || !reason.trim()) {
    throw new AccessRequestError("A reason is required to request organisation access.", 400);
  }
  if (requestedScope === ADMIN_ACCESS_SCOPE.WRITE && !(await hasCapability(actor, ADMIN_CAPABILITY.IMPERSONATE_WRITE))) {
    throw new AccessRequestError("This role cannot request write access.", 403);
  }

  await connectDB();
  // §69 CMP-16: support access to a tenant needs that tenant's active consent (403 and an audit row otherwise).
  try {
    await assertSupportAccessConsent(
      trimmedTenantId,
      { kind: "user", id: actor.id, name: actor.name },
      { requestId: actor.sessionId, ip: actor.ip, userAgent: actor.userAgent },
    );
  } catch (err) {
    if (err instanceof SecurityControlError) throw new AccessRequestError(err.message, err.status);
    throw err;
  }
  const request = await AdminAccessRequest.create({
    adminUserId: actor.id,
    tenantId: trimmedTenantId,
    reason: reason.trim(),
    requestedScope,
    status: ADMIN_ACCESS_REQUEST_STATUS.PENDING,
  });

  await emitPlatformAuditEvent({
    actor,
    tenantId: trimmedTenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
    eventType: PLATFORM_EVENT_TYPE.ORG_ACCESS_REQUESTED,
    severity: PLATFORM_SEVERITY.INFO,
    entityType: "AdminAccessRequest",
    entityId: String(request._id),
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    metadata: { reason: reason.trim(), requestedScope },
  });

  return String(request._id);
}

export async function approveOrgAccess(actor: AdminActor, requestId: string): Promise<void> {
  await requireCapability(actor, ADMIN_CAPABILITY.APPROVE_ORG_ACCESS);
  if (!mongoose.Types.ObjectId.isValid(requestId) || !mongoose.Types.ObjectId.isValid(actor.id)) {
    throw new AccessRequestError("Invalid access request identifier.", 400);
  }

  await connectDB();
  const existing = await AdminAccessRequest.findById(requestId);
  if (!existing) throw new AccessRequestError("Access request not found.", 404);
  if (String(existing.adminUserId) === actor.id) {
    throw new AccessRequestError("You cannot approve your own access request.", 403);
  }
  if (existing.status !== ADMIN_ACCESS_REQUEST_STATUS.PENDING) {
    throw new AccessRequestError(`Request is already ${existing.status}.`, 409);
  }

  const requesterDoc = await AdminUser.findById(existing.adminUserId).select("role status").lean();
  let requesterRole: AdminRoleType = ADMIN_ROLE.SUPPORT_ADMIN;
  if (requesterDoc) {
    if (requesterDoc.status !== ENTITY_STATUS.ACTIVE) {
      throw new AccessRequestError("Requesting admin is no longer active.", 409);
    }
    requesterRole = requesterDoc.role;
    const canRequest = await hasCapability(
      { role: requesterRole },
      ADMIN_CAPABILITY.REQUEST_ORG_ACCESS,
    );
    const canWrite =
      existing.requestedScope !== ADMIN_ACCESS_SCOPE.WRITE ||
      (await hasCapability(
        { role: requesterRole },
        ADMIN_CAPABILITY.IMPERSONATE_WRITE,
      ));
    if (!canRequest || !canWrite) {
      throw new AccessRequestError("Requesting admin no longer holds the required capability for this request.", 409);
    }
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_HOURS * 60 * 60 * 1000); // never open-ended
  const request = await AdminAccessRequest.findOneAndUpdate(
    { _id: requestId, status: ADMIN_ACCESS_REQUEST_STATUS.PENDING },
    {
      $set: {
        status: ADMIN_ACCESS_REQUEST_STATUS.APPROVED,
        approvedBy: new mongoose.Types.ObjectId(actor.id),
        grantedAt: now,
        expiresAt,
      },
    },
    { new: true },
  );
  if (!request) {
    throw new AccessRequestError(`Request is already ${existing.status}.`, 409);
  }

  await emitPlatformAuditEvent({
    actor,
    tenantId: request.tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
    eventType: PLATFORM_EVENT_TYPE.ORG_ACCESS_APPROVED,
    severity: PLATFORM_SEVERITY.WARNING,
    entityType: "AdminAccessRequest",
    entityId: String(request._id),
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    metadata: { requestedScope: request.requestedScope, expiresAt: expiresAt.toISOString(), requestingAdminId: String(request.adminUserId) },
  });
  await emitPlatformAuditEvent({
    actor: { id: String(request.adminUserId), role: requesterRole, sessionId: undefined },
    tenantId: request.tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
    eventType: PLATFORM_EVENT_TYPE.ORG_ACCESS_SESSION_STARTED,
    severity: PLATFORM_SEVERITY.WARNING,
    entityType: "AdminAccessRequest",
    entityId: String(request._id),
    metadata: { requestedScope: request.requestedScope, expiresAt: expiresAt.toISOString(), approvedBy: actor.id },
  });
}

export async function denyOrgAccess(actor: AdminActor, requestId: string, reason: string): Promise<void> {
  await requireCapability(actor, ADMIN_CAPABILITY.APPROVE_ORG_ACCESS);
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw new AccessRequestError("Invalid access request identifier.", 400);
  }
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanReason) {
    throw new AccessRequestError("A reason is required to deny an access request.", 400);
  }

  await connectDB();
  const existing = await AdminAccessRequest.findById(requestId);
  if (!existing) throw new AccessRequestError("Access request not found.", 404);
  if (existing.status !== ADMIN_ACCESS_REQUEST_STATUS.PENDING) {
    throw new AccessRequestError(`Request is already ${existing.status}.`, 409);
  }

  const request = await AdminAccessRequest.findOneAndUpdate(
    { _id: requestId, status: ADMIN_ACCESS_REQUEST_STATUS.PENDING },
    {
      $set: {
        status: ADMIN_ACCESS_REQUEST_STATUS.DENIED,
        deniedReason: cleanReason,
      },
    },
    { new: true },
  );
  if (!request) {
    throw new AccessRequestError(`Request is already ${existing.status}.`, 409);
  }

  await emitPlatformAuditEvent({
    actor,
    tenantId: request.tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
    eventType: PLATFORM_EVENT_TYPE.ORG_ACCESS_DENIED,
    severity: PLATFORM_SEVERITY.INFO,
    entityType: "AdminAccessRequest",
    entityId: String(request._id),
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    metadata: { reason: cleanReason },
  });
}

/** Either the granted admin themselves, or an approver, can end a session early. */
export async function endOrgAccessSession(actor: AdminActor, requestId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw new AccessRequestError("Invalid access request identifier.", 400);
  }
  await connectDB();
  const existing = await AdminAccessRequest.findById(requestId);
  if (!existing) {
    await requireCapability(actor, ADMIN_CAPABILITY.APPROVE_ORG_ACCESS);
    throw new AccessRequestError("Access request not found.", 404);
  }
  const isOwnSession = String(existing.adminUserId) === actor.id;
  if (!isOwnSession) {
    await requireCapability(actor, ADMIN_CAPABILITY.APPROVE_ORG_ACCESS);
  }
  if (existing.status !== ADMIN_ACCESS_REQUEST_STATUS.APPROVED) {
    throw new AccessRequestError(`Request is not an active session (status: ${existing.status}).`, 409);
  }

  const request = await AdminAccessRequest.findOneAndUpdate(
    { _id: requestId, status: ADMIN_ACCESS_REQUEST_STATUS.APPROVED },
    { $set: { status: ADMIN_ACCESS_REQUEST_STATUS.ENDED, endedAt: new Date() } },
    { new: true },
  );
  if (!request) {
    throw new AccessRequestError("Request is no longer an active session.", 409);
  }

  await emitPlatformAuditEvent({
    actor,
    tenantId: request.tenantId,
    eventCategory: PLATFORM_EVENT_CATEGORY.SECURITY,
    eventType: PLATFORM_EVENT_TYPE.ORG_ACCESS_SESSION_ENDED,
    severity: PLATFORM_SEVERITY.INFO,
    entityType: "AdminAccessRequest",
    entityId: String(request._id),
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
    metadata: { endedBySelf: isOwnSession },
  });
}

export async function listAccessRequests(actor: AdminActor, status?: string) {
  const [canApprove, canViewSecurity, canViewAudit] = await Promise.all([
    hasCapability(actor, ADMIN_CAPABILITY.APPROVE_ORG_ACCESS),
    hasCapability(actor, ADMIN_CAPABILITY.VIEW_SECURITY_LOGS),
    hasCapability(actor, ADMIN_CAPABILITY.VIEW_AUDIT_LOGS),
  ]);
  const canViewAll = canApprove || canViewSecurity || canViewAudit;
  if (!canViewAll) {
    // Callers with only REQUEST_ORG_ACCESS can inspect their own requests;
    // callers lacking even that receive an audited AdminForbiddenError (403).
    await requireCapability(actor, ADMIN_CAPABILITY.REQUEST_ORG_ACCESS);
  }
  if (status && !ADMIN_ACCESS_REQUEST_STATUS_VALUES.includes(status as AdminAccessRequestStatus)) {
    throw new AccessRequestError("Invalid access request status filter.", 400);
  }

  await connectDB();
  const filter: Record<string, unknown> = {};
  if (status) filter.status = status;
  if (!canViewAll) filter.adminUserId = actor.id;

  const requests = await AdminAccessRequest.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return requests.map((r) => ({
    id: String(r._id),
    adminUserId: String(r.adminUserId),
    tenantId: r.tenantId,
    reason: r.reason,
    requestedScope: r.requestedScope,
    status: r.status,
    grantedAt: r.grantedAt?.toISOString(),
    expiresAt: r.expiresAt?.toISOString(),
    endedAt: r.endedAt?.toISOString(),
    createdAt: r.createdAt.toISOString(),
  }));
}
