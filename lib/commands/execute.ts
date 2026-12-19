import mongoose from "mongoose";
import CommandRun, { type ICommandRun } from "@/models/ai/CommandRun";
import User from "@/models/auth/User";
import Invoice from "@/models/finance/Invoice";
import { PAYMENT_STATE, type PaymentState } from "@/lib/constants/statuses";
import { postEvent, reverseEntry, type Actor } from "@/lib/accounting/postEvent";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { appendAudit } from "@/lib/audit/chain";
import { recordComplianceAudit } from "@/lib/compliance/audit";
import { executeU2CancelUndo } from "./commands/crossModule";
import { CommandError } from "./errors";
import { ensureLaunchCommandsRegistered, loadMasterSnapshot } from "./commands";
import { buildCommandPreview, previewFields } from "./preview";
import { assertRunNotExpired } from "./questions";
import { assertCanUseRun } from "./registry";
import { withEnabledModules } from "./tenantModules";
import type { AllocationDelta, Resolution } from "./types";

/**
 * PRD §70 / FTG §70 DAA-06 + U1/U4/U8:
 * Transactional approval + execution, SoD gate (GT-DA-06), Period Lock gate (GT-DA-05),
 * Stale Preview Guard (AC-DA-03 / GT-DA-12 `PREVIEW_STALE`), and Mirror Undo (GT-DA-09).
 */

function mapCodeToHttpStatus(code: string): number {
  if (code === "SOD_VIOLATION") return 403;
  if (code === "PERIOD_LOCKED" || code === "PERIOD_SOFT_CLOSED" || code === "PREVIEW_STALE" || code === "DUPLICATE") return 409;
  return 422;
}

function resolutionsToRecord(list: Array<Record<string, unknown>>): Record<string, Resolution> {
  const out: Record<string, Resolution> = {};
  for (const r of list as unknown as Resolution[]) {
    if (r?.slot) out[r.slot] = r;
  }
  return out;
}

export async function approveAndExecuteCommandRun(input: {
  runId: string;
  tenantId: string;
  approver: { id: string; name?: string; role: string; permissions?: string[]; enabledModules?: string[] };
  comment?: string;
  /** For shadow testing without writing ledger entries */
  shadowOnly?: boolean;
}): Promise<{ run: ICommandRun; entryIds: string[]; docId?: string; readOnlyAnswer?: unknown; shadowAgreement?: { ok: boolean } }> {
  ensureLaunchCommandsRegistered();
  if (!mongoose.isValidObjectId(input.runId)) {
    throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  }

  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) {
    throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");
  }
  assertRunNotExpired(run);

  // Permission enforcement under approving user
  const def = assertCanUseRun(await withEnabledModules(input.tenantId, input.approver), run);

  if (run.state === "executed") {
    return {
      run,
      entryIds: (run.result?.entryIds ?? []).map(String),
      docId: run.result?.docId,
    };
  }
  if (run.state !== "proposed") {
    throw new CommandError("INVALID_STATE", 409, `Command run is in state "${run.state}" and cannot be approved.`);
  }

  // GT-DA-06 / SEC-01 Separation of Duties: sensitive commands or reclassifications require a different approver than requester
  // Whoever last set the values is the maker, so an editor cannot approve their own edit.
  const maker = run.preparedBy ?? run.initiator?.userId;
  const initiatorId = maker ? String(maker) : undefined;
  if (
    def.kind === "write" &&
    (def.sensitivity === "sensitive" || def.id === "fin.journal.reclass" || run.initiator?.kind === "agent") &&
    initiatorId &&
    initiatorId === String(input.approver.id)
  ) {
    throw new CommandError("SOD_VIOLATION", 403, "Approver must be a different user from requester (Separation of Duties).");
  }

  // Read-only ask commands execute without ledger mutations or stale check
  const resMap = resolutionsToRecord(run.resolutions);
  const snap = await loadMasterSnapshot(input.tenantId, input.approver);
  const freshPreview = await buildCommandPreview({
    commandId: def.id,
    tenantId: input.tenantId,
    resolutions: resMap,
    snap,
    runDocId: `command:${String(run._id)}:${run.step ?? 1}`,
    confidence: run.confidence ?? 0.9,
    screenContext: run.input?.screenContext,
  });

  if (def.kind === "read") {
    run.state = "executed";
    run.decision = {
      outcome: "approved",
      decidedBy: mongoose.isValidObjectId(input.approver.id) ? new mongoose.Types.ObjectId(input.approver.id) : undefined,
      decidedAt: new Date(),
      reason: input.comment,
    };
    run.readback = freshPreview.readback;
    await run.save();
    return { run, entryIds: [], readOnlyAnswer: freshPreview.draftResult.readOnlyAnswer };
  }

  // Period lock check before stale/execution
  if (
    freshPreview.blockingError &&
    (freshPreview.blockingError.code === "PERIOD_LOCKED" || freshPreview.blockingError.code === "PERIOD_SOFT_CLOSED")
  ) {
    throw new CommandError(freshPreview.blockingError.code, freshPreview.blockingError.status, freshPreview.blockingError.message, {
      checks: freshPreview.checks,
    });
  }

  // AC-DA-03 / GT-DA-12: Stale Preview Guard. The refreshed preview is stored, so it can be reviewed and approved next.
  const expectedHash = run.preview?.hash;
  if (freshPreview.draftResult.questions?.length || (expectedHash && freshPreview.hash !== expectedHash)) {
    await CommandRun.updateOne(
      { _id: run._id, tenantId: input.tenantId, state: "proposed", "preview.hash": expectedHash ?? null },
      { $set: previewFields(freshPreview, run._id) },
    );
    throw new CommandError(
      "PREVIEW_STALE",
      409,
      "Underlying data changed since this preview was prepared. Please inspect the refreshed preview and approve again.",
      {
        previousHash: expectedHash,
        freshHash: freshPreview.hash,
        updatedReadback: freshPreview.readback,
        updatedLines: freshPreview.lines,
        questions: freshPreview.draftResult.questions ?? [],
      },
    );
  }

  if (freshPreview.blockingError) {
    throw new CommandError(freshPreview.blockingError.code, freshPreview.blockingError.status, freshPreview.blockingError.message, {
      checks: freshPreview.checks,
    });
  }

  if (input.shadowOnly) {
    run.agreement = { ok: freshPreview.hash === expectedHash, diffs: freshPreview.hash === expectedHash ? [] : ["hash_mismatch"] };
    await run.save();
    return { run, entryIds: [], shadowAgreement: { ok: run.agreement.ok } };
  }

  // Atomically claim the proposed run -> executing
  const claimed = await CommandRun.findOneAndUpdate(
    { _id: run._id, tenantId: input.tenantId, state: "proposed", "preview.hash": expectedHash ?? null },
    {
      $set: {
        state: "executing",
        decision: {
          outcome: "approved",
          decidedBy: mongoose.isValidObjectId(input.approver.id) ? new mongoose.Types.ObjectId(input.approver.id) : undefined,
          decidedAt: new Date(),
          reason: input.comment,
          ...(run.decision?.edits ? { edits: run.decision.edits } : {}),
        },
      },
    },
    { new: true },
  );

  if (!claimed) {
    throw new CommandError("ALREADY_CLAIMED", 409, "Command run was already decided or executed concurrently.");
  }

  const entryIds: mongoose.Types.ObjectId[] = [];
  let docType: string = def.id;
  let docId: string = String(claimed._id);
  let allocations: AllocationDelta[] | undefined;

  try {
    await ensureDefaultPostingRules();
    const approverActor: Actor = {
      kind: "user",
      id: input.approver.id,
      name: input.approver.name,
      role: input.approver.role,
      permissions: input.approver.permissions,
    };
    const requestedActor: Actor =
      run.initiator?.kind === "agent"
        ? { kind: "agent", id: run.initiator.agentId ?? "aupulens" }
        : {
            kind: "user",
            id: initiatorId ?? input.approver.id,
            role: run.initiator?.role,
          };

    await runFinancialTransaction(async (tx) => {
      const session = tx?.session ?? null;
      entryIds.length = 0; // the transaction may rerun this callback

      if (freshPreview.draftResult.event) {
        const postRes = await postEvent(
          { tenantId: input.tenantId, actor: approverActor, session },
          {
            type: freshPreview.draftResult.event.type,
            version: freshPreview.draftResult.event.version ?? 1,
            docId: `command:${String(claimed._id)}:${claimed.step ?? 1}`,
            docNumber: freshPreview.draftResult.event.docNumber,
            occurredAt: freshPreview.draftResult.event.occurredAt,
            revision: 0,
            module: freshPreview.draftResult.event.module ?? "finance",
            payload: freshPreview.draftResult.event.payload,
            actors:
              initiatorId && initiatorId === String(input.approver.id) && def.sensitivity === "routine"
                ? {
                    postedBy: approverActor,
                  }
                : {
                    requestedBy: requestedActor,
                    approvedBy: approverActor,
                    postedBy: approverActor,
                  },
          },
        );

        if ("code" in postRes) {
          throw new CommandError(postRes.code, mapCodeToHttpStatus(postRes.code), postRes.detail);
        }
        entryIds.push(postRes.entryId);
        docType = "finance.journal";
        docId = String(postRes.entryId);
      }

      if (freshPreview.draftResult.executePost) {
        const execOut = await freshPreview.draftResult.executePost({
          tenantId: input.tenantId,
          actor: input.approver,
          runId: String(claimed._id),
          idempotencyKey: `command:${String(claimed._id)}:${claimed.step ?? 1}`,
          session,
        });
        docType = execOut.docType;
        docId = execOut.docId;
        allocations = execOut.allocations;
        if (execOut.entryIds?.length) {
          entryIds.push(...execOut.entryIds);
        }
      }

      const auditObjectId = entryIds[0] ?? (mongoose.isValidObjectId(docId) ? new mongoose.Types.ObjectId(docId) : (claimed._id as mongoose.Types.ObjectId));
      await appendAudit({
        tenantId: input.tenantId,
        objectType: docType,
        objectId: auditObjectId,
        docNumber: freshPreview.draftResult.event?.docNumber ?? def.id,
        action: `command.${def.id}`,
        fromState: "proposed",
        toState: "executed",
        actor: { kind: "user", id: input.approver.id, ...(input.approver.name ? { name: input.approver.name } : {}) },
        after: { commandRunId: String(claimed._id), draft: freshPreview.draftResult.draft },
        session,
      });
    });

    claimed.state = "executed";
    claimed.draft = freshPreview.draftResult.draft;
    claimed.preview = {
      hash: freshPreview.hash,
      lines: freshPreview.lines as unknown as Array<Record<string, unknown>>,
      checks: freshPreview.checks as unknown as Array<Record<string, unknown>>,
      summary: freshPreview.draftResult.subject,
    };
    claimed.readback = freshPreview.readback;
    claimed.result = { docType, docId, entryIds, ...(allocations?.length ? { allocations } : {}) };
    claimed.undo = { undoClass: def.undoClass };
    await claimed.save();

    return {
      run: claimed,
      entryIds: entryIds.map(String),
      docId,
    };
  } catch (err) {
    const code = err instanceof CommandError ? err.code : "EXECUTION_FAILED";
    const msg = err instanceof Error ? err.message : String(err);
    // Revert back to proposed if blocked cleanly by period lock/SoD, else failed
    const revertState = code === "PREVIEW_STALE" || code === "PERIOD_LOCKED" || code === "PERIOD_SOFT_CLOSED" || code === "SOD_VIOLATION" ? "proposed" : "failed";
    await CommandRun.updateOne(
      { _id: claimed._id, tenantId: input.tenantId },
      { $set: { state: revertState, "result.error": msg } },
    ).catch(() => {});
    throw err;
  }
}

export async function rejectCommandRun(input: {
  runId: string;
  tenantId: string;
  actor: { id: string; role: string; permissions?: string[]; enabledModules?: string[] };
  reason?: string;
}): Promise<ICommandRun> {
  ensureLaunchCommandsRegistered();
  if (!mongoose.isValidObjectId(input.runId)) {
    throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  }
  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");
  assertCanUseRun(await withEnabledModules(input.tenantId, input.actor), run);
  if (run.state !== "asking" && run.state !== "proposed") {
    throw new CommandError("INVALID_STATE", 409, `Cannot reject command run in state "${run.state}".`);
  }
  run.state = "rejected";
  run.decision = {
    outcome: "rejected",
    decidedBy: mongoose.isValidObjectId(input.actor.id) ? new mongoose.Types.ObjectId(input.actor.id) : undefined,
    decidedAt: new Date(),
    reason: input.reason ?? "Rejected by user",
  };
  await run.save();
  return run;
}

/** F32: gives each settled document its balance back in the same transaction as the reversal, keeping payments made since. */
async function restoreAllocations(tenantId: string, allocations: AllocationDelta[], session: mongoose.ClientSession | null) {
  for (const a of allocations) {
    const doc = await Invoice.findOne({ _id: a.invoiceId, tenantId }).session(session);
    const residual = doc ? Math.round(Number(doc.amountResidual ?? 0) * 100) + a.settleMinor : 0;
    const total = doc ? Math.round(Number(doc.amountTotal ?? 0) * 100) : 0;
    if (!doc || residual > total) {
      throw new CommandError("UNDO_CONFLICT", 409, "The settled document changed since this payment, so it cannot be undone here. Post a correction instead.");
    }
    doc.amountResidual = Number((residual / 100).toFixed(2));
    doc.paymentState = (
      residual === a.residualBeforeMinor ? a.paymentStateBefore : residual === total ? PAYMENT_STATE.NOT_PAID : PAYMENT_STATE.PARTIAL
    ) as PaymentState;
    await doc.save({ session: session ?? undefined });
  }
}

export async function undoCommandRun(input: {
  runId: string;
  tenantId: string;
  actor: { id: string; name?: string; role: string; permissions?: string[]; enabledModules?: string[] };
  reason: string;
}): Promise<{ run: ICommandRun; reversalEntryIds: string[] }> {
  ensureLaunchCommandsRegistered();
  if (!input.reason || !input.reason.trim()) {
    throw new CommandError("REASON_REQUIRED", 422, "An undo reason is required.");
  }
  if (!mongoose.isValidObjectId(input.runId)) {
    throw new CommandError("INVALID_RUN_ID", 400, "Invalid command run ID.");
  }

  const run = await CommandRun.findOne({ _id: input.runId, tenantId: input.tenantId });
  if (!run) throw new CommandError("COMMAND_RUN_NOT_FOUND", 404, "Command run not found.");
  const def = assertCanUseRun(await withEnabledModules(input.tenantId, input.actor), run);
  if (run.state === "undone") {
    return { run, reversalEntryIds: (run.undo?.reversalEntryIds ?? []).map(String) };
  }
  if (run.state !== "executed") {
    throw new CommandError("INVALID_STATE", 409, `Only executed commands can be undone (current state: "${run.state}").`);
  }

  const undoClass = run.undo?.undoClass ?? def.undoClass;

  if (undoClass === "U8") {
    throw new CommandError("NOT_UNDOABLE", 422, "Read-only commands have no side effects to undo.");
  }

  const reversalEntryIds: mongoose.Types.ObjectId[] = [];

  if (undoClass === "U4" && def.id === "admin.access.grant") {
    const draft = (run.draft ?? {}) as { userId?: string; previousPermissions?: string[]; grantPermission?: string };
    if (!draft.userId) throw new CommandError("UNDO_UNAVAILABLE", 422, "Missing user target for permission rollback.");
    if (!draft.grantPermission) throw new CommandError("UNDO_UNAVAILABLE", 422, "Missing granted permission for rollback.");
    // F37: take back only what this run added, so later grants and a permission held before it stay.
    const removed = (draft.previousPermissions ?? []).includes(draft.grantPermission) ? [] : [draft.grantPermission];
    const uDoc = await User.findOneAndUpdate(
      { _id: draft.userId, tenantId: input.tenantId },
      { $pull: { permissions: { $in: removed } } },
      { new: false },
    );
    if (!uDoc) throw new CommandError("USER_NOT_FOUND", 404, "Target user not found for undo.");
    const beforePerms = [...(uDoc.permissions ?? [])];
    await recordComplianceAudit({
      tenantId: input.tenantId,
      objectType: "admin.user",
      objectId: uDoc._id as mongoose.Types.ObjectId,
      docNumber: uDoc.email,
      action: "permission.grant.undo",
      actor: { kind: "user", id: input.actor.id, name: input.actor.name },
      before: { permissions: beforePerms },
      after: { permissions: beforePerms.filter((p) => !removed.includes(p)) },
    });
  } else if (undoClass === "U2" && run.result?.docType && run.result?.docId) {
    await executeU2CancelUndo({
      tenantId: input.tenantId,
      docType: run.result.docType,
      docId: run.result.docId,
      reason: input.reason.trim(),
      actor: input.actor,
    });
  } else {
    // U1: Mirror reversal of posted journal entry (GT-DA-09 — never deletes original journal!)
    const entryIds = run.result?.entryIds ?? [];
    if (entryIds.length === 0) {
      throw new CommandError("NOTHING_TO_REVERSE", 422, "No posted journal entry recorded to reverse.");
    }
    const actor: Actor = {
      kind: "user",
      id: input.actor.id,
      name: input.actor.name,
      role: input.actor.role,
      permissions: input.actor.permissions,
    };
    await runFinancialTransaction(async (tx) => {
      const session = tx?.session ?? null;
      reversalEntryIds.length = 0; // the transaction may rerun this callback
      for (const eid of entryIds) {
        const rev = await reverseEntry({ tenantId: input.tenantId, actor, session }, eid, `Undo: ${input.reason.trim()}`);
        if ("code" in rev) {
          throw new CommandError(rev.code, mapCodeToHttpStatus(rev.code), rev.detail);
        }
        reversalEntryIds.push(rev.entryId);
      }
      await restoreAllocations(input.tenantId, run.result?.allocations ?? [], session);
      await appendAudit({
        tenantId: input.tenantId,
        objectType: "command.run",
        objectId: run._id as mongoose.Types.ObjectId,
        docNumber: def.id,
        action: "command.undo",
        fromState: "executed",
        toState: "undone",
        actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        reasonCode: input.reason.trim(),
        after: { reversalEntryIds: reversalEntryIds.map(String) },
        session,
      });
    });
  }

  run.state = "undone";
  run.undo = {
    undoClass,
    undoneAt: new Date(),
    undoneBy: mongoose.isValidObjectId(input.actor.id) ? new mongoose.Types.ObjectId(input.actor.id) : undefined,
    reversalEntryIds,
    reason: input.reason.trim(),
  };
  await run.save();

  return { run, reversalEntryIds: reversalEntryIds.map(String) };
}
