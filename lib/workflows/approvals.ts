import mongoose, { type ClientSession } from "mongoose";
import PlatformApprovalPolicy, {
  PlatformApprovalRequest,
  type IApprovalPolicyLevel,
  type IPlatformApprovalRequest,
} from "@/models/platform/ApprovalPolicy";
import WorkflowRun from "@/models/studio/WorkflowRun";
import User from "@/models/auth/User";
import Employee from "@/models/hr/Employee";
import Department from "@/models/hr/Department";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { evaluateJsonLogic, WorkflowError } from "./types";

/**
 * PLT-08 (CM03 pp. 10, 34): Multi-level approval policies, level condition
 * evaluation, quorum enforcement, SLA escalation, and workflow resume callback hooks.
 */

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function resolveApproversForLevel(
  tenantId: string,
  level: IApprovalPolicyLevel,
  requesterId?: string,
  session?: ClientSession | null,
): Promise<string[]> {
  const ids = new Set<string>();
  const spec = level.approvers ?? {};

  if (Array.isArray(spec.userIds)) {
    for (const uid of spec.userIds) {
      if (uid && mongoose.Types.ObjectId.isValid(String(uid))) ids.add(String(uid));
    }
  }

  if (spec.manager && requesterId && mongoose.Types.ObjectId.isValid(requesterId)) {
    try {
      const reqUser = await User.findOne({ _id: requesterId, tenantId }, "email").session(session ?? null).lean<any>();
      const empQuery = reqUser?.email ? { tenantId, email: reqUser.email } : { tenantId, userId: requesterId };
      const emp = await Employee.findOne(empQuery).session(session ?? null).lean<any>();
      if (spec.manager === "requester" && emp?.reportsTo) {
        ids.add(String(emp.reportsTo));
      } else if (spec.manager === "department" && emp?.departmentId) {
        const dept = await Department.findOne({ _id: emp.departmentId, tenantId }).session(session ?? null).lean<any>();
        if (dept?.managerId) ids.add(String(dept.managerId));
      }
    } catch {
      // Non-HR workspaces fall back cleanly to role/admin lookup below
    }
  }

  if (spec.role) {
    const roleMatches = await User.find(
      { tenantId, role: new RegExp(`^${escapeRegex(spec.role)}$`, "i"), status: "active" },
      "_id",
    )
      .session(session ?? null)
      .lean<Array<{ _id: unknown }>>();
    for (const u of roleMatches) ids.add(String(u._id));

    if (ids.size === 0) {
      const fallbackAdmins = await User.find({ tenantId, role: "admin", status: "active" }, "_id")
        .session(session ?? null)
        .lean<Array<{ _id: unknown }>>();
      for (const u of fallbackAdmins) ids.add(String(u._id));
    }
  }

  return [...ids];
}

export function matchApplicablePolicyLevels(
  levels: IApprovalPolicyLevel[],
  context: Record<string, unknown>,
): IApprovalPolicyLevel[] {
  const sorted = [...(levels ?? [])].sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
  return sorted.filter((lvl) => evaluateJsonLogic(lvl.when, context));
}

export async function createApprovalRequestForPolicy(input: {
  tenantId: string;
  policyKey: string;
  requestedBy: string;
  context: Record<string, unknown>;
  workflowRunId?: mongoose.Types.ObjectId;
  workflowStepIndex?: number;
  docType?: string;
  docId?: string;
  subjectLabel?: string;
  session?: ClientSession | null;
}): Promise<{ autoApproved: boolean; request: IPlatformApprovalRequest | null }> {
  const { tenantId, policyKey, requestedBy, context, session } = input;
  const policy = await PlatformApprovalPolicy.findOne({ tenantId, key: policyKey, enabled: true })
    .session(session ?? null)
    .lean();

  if (!policy) {
    throw new WorkflowError("APPROVAL_POLICY_NOT_FOUND", 404, `Approval policy "${policyKey}" not found or disabled.`);
  }

  const matched = matchApplicablePolicyLevels(policy.levels ?? [], context);
  if (matched.length === 0) {
    return { autoApproved: true, request: null };
  }

  const firstLevel = matched[0];
  const approverIds = await resolveApproversForLevel(tenantId, firstLevel, requestedBy, session);
  const dueAt =
    typeof policy.slaHours === "number" && policy.slaHours > 0
      ? new Date(Date.now() + policy.slaHours * 3_600_000)
      : undefined;

  const docs = await PlatformApprovalRequest.create(
    [
      {
        tenantId,
        policyKey: policy.key,
        policyId: policy._id,
        ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
        ...(typeof input.workflowStepIndex === "number" ? { workflowStepIndex: input.workflowStepIndex } : {}),
        ...(input.docType ? { docType: input.docType } : {}),
        ...(input.docId ? { docId: input.docId } : {}),
        ...(input.subjectLabel ? { subjectLabel: input.subjectLabel } : {}),
        requestedBy,
        currentLevel: 0,
        totalLevels: matched.length,
        matchedLevels: matched,
        approverIds,
        approverRole: firstLevel.approvers?.role,
        quorum: firstLevel.quorum === "all" ? "all" : 1,
        decisions: [],
        status: "pending",
        ...(dueAt ? { dueAt } : {}),
        contextSnapshot: context,
      },
    ],
    { session: session ?? undefined },
  );

  return { autoApproved: false, request: docs[0] };
}

export async function decideApprovalRequest(input: {
  tenantId: string;
  requestId: string;
  userId: string;
  userRole?: string;
  decision: "approved" | "rejected";
  note?: string;
  session?: ClientSession | null;
}): Promise<{ request: IPlatformApprovalRequest; levelAdvanced: boolean; resolved: boolean }> {
  const { tenantId, requestId, userId, userRole, decision, note, session } = input;
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw new WorkflowError("APPROVAL_NOT_FOUND", 404, `Invalid approval request id "${requestId}".`);
  }

  const reqDoc = await PlatformApprovalRequest.findOne({ _id: requestId, tenantId }).session(session ?? null);
  if (!reqDoc) {
    throw new WorkflowError("APPROVAL_NOT_FOUND", 404, `Approval request "${requestId}" not found.`);
  }
  if (reqDoc.status !== "pending" && reqDoc.status !== "escalated") {
    throw new WorkflowError("INVALID_DECISION_STATE", 409, `Approval request is already "${reqDoc.status}".`);
  }

  const normalizedRole = String(userRole ?? "").toLowerCase();
  const isAdminOverride = normalizedRole === "admin" || normalizedRole === "master-admin";
  const matchesEscalatedRole =
    reqDoc.status === "escalated" &&
    reqDoc.escalatedToRole &&
    reqDoc.escalatedToRole.toLowerCase() === normalizedRole;
  const isDesignatedApprover = reqDoc.approverIds.includes(userId);

  if (!isDesignatedApprover && !isAdminOverride && !matchesEscalatedRole) {
    throw new WorkflowError("FORBIDDEN", 403, "You are not authorized to decide this approval request.");
  }

  const alreadyDecidedAtLevel = (reqDoc.decisions ?? []).some(
    (d) => d.level === reqDoc.currentLevel && d.userId === userId,
  );
  if (alreadyDecidedAtLevel) {
    throw new WorkflowError("DUPLICATE_DECISION", 409, "You have already recorded a decision for this approval level.");
  }

  const policy = await PlatformApprovalPolicy.findOne({ _id: reqDoc.policyId, tenantId })
    .session(session ?? null)
    .lean();

  reqDoc.decisions.push({
    level: reqDoc.currentLevel,
    userId,
    decision,
    ...(note ? { note } : {}),
    decidedAt: new Date(),
  });

  if (decision === "rejected") {
    reqDoc.status = "rejected";
    await reqDoc.save({ session: session ?? undefined });

    if (reqDoc.workflowRunId) {
      await WorkflowRun.updateOne(
        { _id: reqDoc.workflowRunId, tenantId },
        {
          $set: {
            status: "failed",
            error: note ? `Approval rejected: ${note}` : "Approval rejected",
            completedAt: new Date(),
          },
        },
        { session: session ?? undefined },
      );
    }

    await enqueueBusinessEvent({
      tenantId,
      eventKey: "workflow.approval.decided",
      idempotencyKey: `workflow.approval.decided:${reqDoc._id}:rejected`,
      payload: {
        version: 1,
        documentId: String(reqDoc._id),
        status: "rejected",
        data: { policyKey: reqDoc.policyKey, workflowRunId: reqDoc.workflowRunId ? String(reqDoc.workflowRunId) : undefined },
        occurredAt: new Date().toISOString(),
      },
      session,
    });

    return { request: reqDoc, levelAdvanced: false, resolved: true };
  }

  const approvalsAtLevel = new Set(
    reqDoc.decisions.filter((d) => d.level === reqDoc.currentLevel && d.decision === "approved").map((d) => d.userId),
  );
  const requiredCount = reqDoc.quorum === "all" ? Math.max(1, reqDoc.approverIds.length) : 1;
  const levelCleared = approvalsAtLevel.size >= requiredCount;

  if (!levelCleared) {
    await reqDoc.save({ session: session ?? undefined });
    return { request: reqDoc, levelAdvanced: false, resolved: false };
  }

  const nextLevelIndex = reqDoc.currentLevel + 1;
  if (nextLevelIndex < reqDoc.totalLevels) {
    const nextLevelDef = reqDoc.matchedLevels[nextLevelIndex];
    const nextApproverIds = await resolveApproversForLevel(tenantId, nextLevelDef, reqDoc.requestedBy, session);
    reqDoc.currentLevel = nextLevelIndex;
    reqDoc.approverIds = nextApproverIds;
    reqDoc.approverRole = nextLevelDef?.approvers?.role;
    reqDoc.quorum = nextLevelDef?.quorum === "all" ? "all" : 1;
    reqDoc.status = "pending";
    if (typeof policy?.slaHours === "number" && policy.slaHours > 0) {
      reqDoc.dueAt = new Date(Date.now() + policy.slaHours * 3_600_000);
    }
    await reqDoc.save({ session: session ?? undefined });
    return { request: reqDoc, levelAdvanced: true, resolved: false };
  }

  reqDoc.status = "approved";
  await reqDoc.save({ session: session ?? undefined });

  await enqueueBusinessEvent({
    tenantId,
    eventKey: "workflow.approval.decided",
    idempotencyKey: `workflow.approval.decided:${reqDoc._id}:approved`,
    payload: {
      version: 1,
      documentId: String(reqDoc._id),
      status: "approved",
      data: {
        policyKey: reqDoc.policyKey,
        workflowRunId: reqDoc.workflowRunId ? String(reqDoc.workflowRunId) : undefined,
      },
      occurredAt: new Date().toISOString(),
    },
    session,
  });

  return { request: reqDoc, levelAdvanced: false, resolved: true };
}

export async function sweepOverdueApprovals(tenantId?: string): Promise<{ escalated: number }> {
  const now = new Date();
  const overdue = await PlatformApprovalRequest.find({
    ...(tenantId ? { tenantId } : {}),
    status: "pending",
    dueAt: { $lte: now },
  }).lean();

  let escalated = 0;
  for (const item of overdue) {
    const policy = await PlatformApprovalPolicy.findOne({ _id: item.policyId, tenantId: item.tenantId }).lean();
    if (!policy?.escalateTo?.role) continue;
    const res = await PlatformApprovalRequest.updateOne(
      { _id: item._id, status: "pending" },
      {
        $set: {
          status: "escalated",
          escalatedAt: now,
          escalatedToRole: policy.escalateTo.role,
        },
      },
    );
    if (res.modifiedCount === 1) escalated += 1;
  }

  return { escalated };
}
