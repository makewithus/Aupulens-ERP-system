import mongoose from "mongoose";
import type { ClientSession } from "mongoose";
import AiEvent from "@/models/ai/AiEvent";
import DocumentAudit, { type IDocumentAudit } from "@/models/shared/DocumentAudit";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { isSoleActiveUser } from "@/lib/accounting/billApproval";
import { assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { ENGINE_MISMATCH, engineMismatchMessage } from "@/lib/platform/documentEngine";
import {
  KernelError,
  type AvailableAction,
  type CreateDocumentInput,
  type DocTypeDef,
  type KernelActor,
  type PatchDocumentInput,
  type PeriodCheckConfig,
  type TransitionContext,
  type TransitionDef,
  type TransitionDocumentInput,
} from "./types";

/**
 * PLT-05 (CM03 pp. 7-9, 26-34): Shared Document Kernel.
 *
 * Guarantees for registered document types:
 * 1. State changes flow exclusively through named transitions with conditional CAS writes (`409` on illegal/race).
 * 2. Every transition validates RBAC, SoD (`403 SOD_VIOLATION`), period/FY locks (`422`), and domain guards.
 * 3. Document mutation, `doc_audits` append-only entry, `doc_transitions` idempotency receipt, and `business_events`
 *    outbox write execute sequentially inside one MongoDB transaction (`runFinancialTransaction`).
 */

const REGISTRY = new Map<string, DocTypeDef>();
const STANDARD_STATE_KEYS = new Set([
  "status",
  "state",
  "moveStatus",
  "productionStatus",
  "paymentState",
  "paymentStatus",
]);

let kernelReadyPromise: Promise<void> | null = null;

export async function ensureKernelReady(): Promise<void> {
  if (!kernelReadyPromise) {
    kernelReadyPromise = Promise.all([
      DocumentAudit.init().catch(() => {}),
      DocTransitionRecord.init().catch(() => {}),
      AiEvent.init().catch(() => {}),
    ])
      .then(() => undefined)
      .catch((err) => {
        kernelReadyPromise = null;
        throw err;
      });
  }
  return kernelReadyPromise;
}

export function registerDocType(def: DocTypeDef): void {
  const existing = REGISTRY.get(def.type);
  if (existing && existing !== def) {
    throw new Error(`Kernel docType "${def.type}" is already registered.`);
  }
  REGISTRY.set(def.type, def);
}

export function getDocType(docType: string): DocTypeDef {
  const def = REGISTRY.get(docType);
  if (!def) {
    throw new KernelError("DOC_TYPE_UNKNOWN", `Unknown kernel document type "${docType}".`);
  }
  return def;
}

export function listDocTypes(): string[] {
  return [...REGISTRY.keys()];
}

function parseObjectId(docId: string): mongoose.Types.ObjectId {
  if (!docId || !mongoose.Types.ObjectId.isValid(docId)) {
    throw new KernelError("DOC_NOT_FOUND", `Invalid document id "${docId}".`);
  }
  return new mongoose.Types.ObjectId(docId);
}

function assertRole(roles: readonly string[] | undefined, action: string, actor: KernelActor): void {
  if (actor.kind === "system" || !roles || roles.length === 0) return;
  if (!actor.role || !roles.includes(actor.role)) {
    throw new KernelError(
      "FORBIDDEN",
      `Role "${actor.role ?? "none"}" is not permitted to perform "${action}".`,
      { action, allowedRoles: roles },
    );
  }
}

function assertRoleAllowed(def: DocTypeDef, tDef: TransitionDef, actor: KernelActor): void {
  assertRole(tDef.roles ?? def.roles, tDef.name, actor);
}

/** Document-level access (`DocTypeDef.roles`): list, read, timeline, create and edit. */
export function assertDocTypeAccess(docType: string, actor: KernelActor): void {
  assertRole(getDocType(docType).roles, `access ${docType}`, actor);
}

async function runPeriodCheck(
  tenantId: string,
  config: PeriodCheckConfig | undefined,
  doc: Record<string, any>,
  payload: Record<string, unknown> | undefined,
  session: ClientSession | null,
): Promise<void> {
  if (!config) return;
  const dateVal = config.getDate(doc, payload);
  if (!dateVal) return;
  const lockModule = typeof config.module === "function" ? config.module(doc) : config.module;
  try {
    if (config.checkFiscalYear !== false) {
      await assertFiscalYearsOpen(tenantId, [dateVal as Date | string], session);
    }
    if (lockModule) {
      await assertTransactionNotLocked(tenantId, lockModule, dateVal as Date | string);
    }
  } catch (err) {
    if (err instanceof TransactionLockError) {
      throw new KernelError("PERIOD_CLOSED", err.message, { module: lockModule });
    }
    throw err;
  }
}

async function checkSod(
  tenantId: string,
  def: DocTypeDef,
  tDef: TransitionDef,
  doc: Record<string, any>,
  actor: KernelActor,
  session: ClientSession | null,
): Promise<string | undefined> {
  if (!tDef.sod || tDef.sod.notSameActorAs.length === 0) return;
  if (actor.kind === "system") return;

  const audits = await DocumentAudit.find(
    {
      tenantId,
      docType: def.type,
      docId: doc._id,
      action: { $in: tDef.sod.notSameActorAs },
    },
    "action actor approvedBy",
  )
    .session(session)
    .lean<Array<Pick<IDocumentAudit, "action" | "actor" | "approvedBy">>>();

  const { message, soleUserNotice } = tDef.sod;
  const conflict = async (conflictingAction: string, fallback: string) => {
    if (soleUserNotice && actor.kind === "user" && (await isSoleActiveUser(tenantId, actor.id, session))) return soleUserNotice;
    throw new KernelError("SOD_VIOLATION", message ?? fallback, { conflictingAction, actorId: actor.id });
  };

  for (const a of audits) {
    if (a.actor?.id === actor.id || a.approvedBy?.id === actor.id) {
      return conflict(a.action, `Segregation of duties violation: actor who performed "${a.action}" cannot execute "${tDef.name}".`);
    }
  }

  // Fallback for pre-kernel documents that have createdBy but no doc_audits row yet.
  const hasCreateAudit = audits.some((a) => a.action === "create");
  if (!hasCreateAudit && tDef.sod.notSameActorAs.includes("create") && doc.createdBy) {
    if (String(doc.createdBy) === actor.id) {
      return conflict("create", `Segregation of duties violation: creator cannot execute "${tDef.name}".`);
    }
  }
}

/** I-31: a document started on the old engine is moved, cancelled and reversed only there. */
async function assertKernelDocument(tenantId: string, def: DocTypeDef, doc: Record<string, any>, session: ClientSession | null): Promise<void> {
  const engine = def.engineOf ? await def.engineOf(doc, { tenantId, session }) : doc.engine;
  if (engine === "legacy") throw new KernelError(ENGINE_MISMATCH, engineMismatchMessage(engine), { engine });
}

function getBlockedStateFields(def: DocTypeDef): Set<string> {
  const set = new Set(STANDARD_STATE_KEYS);
  set.add(def.statusField);
  for (const extra of def.stateFieldsToReject ?? []) set.add(extra);
  return set;
}

export async function createDocument(input: CreateDocumentInput) {
  const { tenantId, docType, actor, idempotencyKey, proposalId, auditExtra } = input;
  if (!tenantId) throw new KernelError("VALIDATION_ERROR", "tenantId is required.");

  const def = getDocType(docType);
  assertDocTypeAccess(docType, actor);
  await ensureKernelReady();

  const data = { ...input.data };
  delete data.engine; // I-31: stamped by the server, never by the caller
  const prepared = def.beforeCreate
    ? await def.beforeCreate(data, { tenantId, actor, session: input.session ?? null })
    : data;

  const blockedStates = getBlockedStateFields(def);
  for (const k of blockedStates) {
    delete prepared[k];
  }
  prepared.tenantId = tenantId;
  prepared[def.statusField] = def.initialState;
  if (!prepared.createdBy && actor.kind === "user" && mongoose.Types.ObjectId.isValid(actor.id)) {
    prepared.createdBy = new mongoose.Types.ObjectId(actor.id);
  }

  let createdDoc: Record<string, any> | null = null;
  let createdAudit: Record<string, any> | null = null;
  let eventIds: string[] = [];

  await withKernelSession(input.session, input.afterCommit, async (session) => {
    await runPeriodCheck(tenantId, def.defaultPeriodCheck, prepared, undefined, session);

    const docs = await def.model.create([prepared], { session: session ?? undefined });
    const doc = docs[0];
    const plain = doc.toObject ? doc.toObject() : doc;
    const docNumber = def.getDocNumber?.(plain);
    const nowIso = new Date().toISOString();

    const ev = await enqueueBusinessEvent({
      tenantId,
      eventKey: "doc.created",
      idempotencyKey: idempotencyKey ? `doc.created:${idempotencyKey}` : `doc.created:${docType}:${doc._id}`,
      payload: {
        version: 1,
        docType,
        documentId: String(doc._id),
        ...(docNumber ? { documentNumber: docNumber } : {}),
        status: def.initialState,
        occurredAt: nowIso,
      },
      session,
    });
    eventIds = [ev.eventId];

    const auditDocs = await DocumentAudit.create(
      [
        {
          tenantId,
          docType,
          docId: doc._id,
          ...(docNumber ? { docNumber } : {}),
          action: "create",
          fromState: null,
          toState: def.initialState,
          actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          ...(proposalId ? { proposalId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          eventIds: [new mongoose.Types.ObjectId(ev.eventId)],
          changedFields: Object.keys(prepared).filter((k) => k !== "tenantId"),
          ...auditExtra,
        },
      ],
      { session: session ?? undefined },
    );

    createdDoc = plain;
    createdAudit = auditDocs[0].toObject ? auditDocs[0].toObject() : auditDocs[0];
  });

  return { doc: createdDoc!, audit: createdAudit!, eventIds };
}

async function withKernelSession<T>(
  callerSession: ClientSession | null | undefined,
  callerAfterCommit: Array<() => Promise<void> | void> | undefined,
  fn: (session: ClientSession | null, afterCommit: Array<() => Promise<void> | void>) => Promise<T>,
): Promise<T> {
  if (callerSession !== undefined) {
    const ownedAfterCommit: Array<() => Promise<void> | void> = [];
    const targetAfterCommit = callerAfterCommit ?? ownedAfterCommit;
    const result = await fn(callerSession, targetAfterCommit);
    if (!callerAfterCommit) {
      for (const effect of ownedAfterCommit) await effect();
    }
    return result;
  }
  return runFinancialTransaction(async (tx) => fn(tx?.session ?? null, tx?.afterCommit ?? []));
}

export async function patchDocument(input: PatchDocumentInput) {
  const { tenantId, docType, docId, patch, actor, session: callerSession } = input;
  if (!tenantId) throw new KernelError("VALIDATION_ERROR", "tenantId is required.");

  const def = getDocType(docType);
  assertDocTypeAccess(docType, actor);
  const oid = parseObjectId(docId);

  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new KernelError("VALIDATION_ERROR", "Request body must be a JSON object.");
  }

  // PT-2: PATCH may never mutate workflow state directly.
  const blockedStates = getBlockedStateFields(def);
  const attemptedStateFields = Object.keys(patch).filter((k) => blockedStates.has(k));
  if (attemptedStateFields.length > 0) {
    throw new KernelError(
      "STATE_FIELD",
      `Direct mutation of state field (${attemptedStateFields.join(", ")}) via PATCH is forbidden. Use POST /actions/:action instead.`,
      { fields: attemptedStateFields },
    );
  }

  const allowedSet = new Set(def.editableFields);
  const patchKeys = Object.keys(patch).filter((k) => allowedSet.has(k));
  if (patchKeys.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "No editable fields provided in PATCH body.");
  }

  const filteredPatch: Record<string, unknown> = {};
  for (const k of patchKeys) filteredPatch[k] = patch[k];

  await ensureKernelReady();

  let updatedDoc: Record<string, any> | null = null;
  let auditDoc: Record<string, any> | null = null;

  await withKernelSession(callerSession, undefined, async (session) => {
    const existing = await def.model.findOne({ _id: oid, tenantId }).session(session).lean<Record<string, any>>();
    if (!existing) {
      throw new KernelError("DOC_NOT_FOUND", `${docType} "${docId}" was not found.`);
    }

    const currentState = String(existing[def.statusField]);
    if (def.immutableStates?.includes(currentState)) {
      throw new KernelError(
        "INVALID_TRANSITION",
        `Cannot edit fields of ${docType} in state "${currentState}".`,
        { state: currentState },
      );
    }

    const normalized = def.beforePatch
      ? await def.beforePatch({ ...filteredPatch }, existing, { tenantId, actor, session })
      : filteredPatch;
    for (const k of blockedStates) delete normalized[k];

    await runPeriodCheck(tenantId, def.defaultPeriodCheck, { ...existing, ...normalized }, normalized, session);

    const updated = await def.model
      .findOneAndUpdate(
        { _id: oid, tenantId, [def.statusField]: currentState },
        { $set: normalized },
        { new: true, runValidators: true, session },
      )
      .lean<Record<string, any>>();

    if (!updated) {
      throw new KernelError("STATE_CHANGED", "Document state changed concurrently; reload and retry.");
    }

    const docNumber = def.getDocNumber?.(updated);
    const auditDocs = await DocumentAudit.create(
      [
        {
          tenantId,
          docType,
          docId: oid,
          ...(docNumber ? { docNumber } : {}),
          action: "update",
          fromState: currentState,
          toState: currentState,
          actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          eventIds: [],
          changedFields: Object.keys(normalized),
        },
      ],
      { session: session ?? undefined },
    );

    updatedDoc = updated;
    auditDoc = auditDocs[0].toObject ? auditDocs[0].toObject() : auditDocs[0];
  });

  return { doc: updatedDoc!, audit: auditDoc! };
}

export async function transition(input: TransitionDocumentInput) {
  const {
    tenantId,
    docType,
    docId,
    action,
    actor,
    idempotencyKey,
    payload,
    reason,
    approvedBy,
    proposalId,
    skipDocTransitionEvent,
    auditExtra,
    session: callerSession,
    afterCommit: callerAfterCommit,
  } = input;
  if (!tenantId) throw new KernelError("VALIDATION_ERROR", "tenantId is required.");
  if (!idempotencyKey || !idempotencyKey.trim()) {
    throw new KernelError("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required for document actions.");
  }

  const def = getDocType(docType);
  const tDef = def.transitions[action];
  if (!tDef) {
    throw new KernelError("ACTION_UNKNOWN", `Unknown action "${action}" on document type "${docType}".`);
  }

  const oid = parseObjectId(docId);
  await ensureKernelReady();

  let resultDoc: Record<string, any> | null = null;
  let resultAudit: Record<string, any> | null = null;
  let resultEventIds: string[] = [];
  let deduped = false;
  let notice = undefined as string | undefined;

  await withKernelSession(callerSession, callerAfterCommit, async (session, afterCommit) => {

    // 1. Idempotency check (inside tx sequentially so retried calls see committed receipt).
    const existingReceipt = await DocTransitionRecord.findOne({
      tenantId,
      docType,
      docId: oid,
      action,
      idempotencyKey,
    })
      .session(session)
      .lean();

    if (existingReceipt) {
      const currentDoc = await def.model.findOne({ _id: oid, tenantId }).session(session).lean<Record<string, any>>();
      const currentAudit = await DocumentAudit.findById(existingReceipt.auditId).session(session).lean<Record<string, any>>();
      resultDoc = currentDoc;
      resultAudit = currentAudit;
      resultEventIds = (existingReceipt.eventIds ?? []).map(String);
      deduped = true;
      return;
    }

    // 2. Load document sequentially.
    const existingDoc = await def.model.findOne({ _id: oid, tenantId }).session(session).lean<Record<string, any>>();
    if (!existingDoc) {
      throw new KernelError("DOC_NOT_FOUND", `${docType} "${docId}" was not found.`);
    }

    await assertKernelDocument(tenantId, def, existingDoc, session);

    const fromState = String(existingDoc[def.statusField]);
    if (!tDef.from.includes(fromState)) {
      throw new KernelError(
        "INVALID_TRANSITION",
        `Action "${action}" is not allowed from state "${fromState}" (allowed from: ${tDef.from.join(", ")}).`,
        { action, fromState, allowedFrom: tDef.from, toState: tDef.to },
      );
    }

    // 3. RBAC & SoD (PT-4).
    assertRoleAllowed(def, tDef, actor);
    notice = await checkSod(tenantId, def, tDef, existingDoc, actor, session);

    if (tDef.requireReason && (!reason || !reason.trim())) {
      throw new KernelError("VALIDATION_ERROR", `Action "${action}" requires a reason.`);
    }

    const ctx: TransitionContext = {
      tenantId,
      docType,
      action,
      doc: existingDoc,
      previousState: fromState,
      toState: tDef.to,
      actor,
      approvedBy,
      proposalId,
      reason,
      payload,
      session,
      afterCommit,
    };

    // 4. Period / FY lock + domain guard.
    await runPeriodCheck(tenantId, tDef.periodCheck ?? def.defaultPeriodCheck, existingDoc, payload, session);
    if (tDef.guard) {
      try {
        await tDef.guard(ctx);
      } catch (err) {
        if (err instanceof KernelError) throw err;
        throw new KernelError("GUARD_FAILED", err instanceof Error ? err.message : "Transition guard failed.");
      }
    }

    // 5. Domain effects inside same transaction.
    const rawExtra = await tDef.effects?.(ctx);
    const extraSet: Record<string, unknown> = rawExtra && typeof rawExtra === "object" ? { ...rawExtra } : {};
    let targetState = tDef.to;
    if (typeof extraSet.__toState === "string" && extraSet.__toState) {
      targetState = extraSet.__toState;
      delete extraSet.__toState;
    }

    // 6. Conditional CAS state write (`fromState` prevents concurrent double transition -> 409).
    const updatedDoc = await def.model
      .findOneAndUpdate(
        { _id: oid, tenantId, [def.statusField]: fromState },
        { $set: { ...extraSet, ...(def.engineOf && !existingDoc.engine ? { engine: "kernel" } : {}), [def.statusField]: targetState } },
        { new: true, runValidators: true, session },
      )
      .lean<Record<string, any>>();

    if (!updatedDoc) {
      throw new KernelError(
        "STATE_CHANGED",
        `Document state changed concurrently while executing "${action}"; reload and retry.`,
        { action, expectedState: fromState },
      );
    }

    // 7. Enqueue business outbox event(s) sequentially inside same session (PT-3 atomicity).
    const docNumber = def.getDocNumber?.(updatedDoc);
    const nowIso = new Date().toISOString();
    const collectedEventIds: string[] = [];

    if (!skipDocTransitionEvent) {
      const mainEvent = await enqueueBusinessEvent({
        tenantId,
        eventKey: "doc.transitioned",
        idempotencyKey: `doc.transitioned:${docType}:${oid}:${action}:${idempotencyKey}`,
        payload: {
          version: 1,
          docType,
          action,
          documentId: String(oid),
          ...(docNumber ? { documentNumber: docNumber } : {}),
          status: targetState,
          previousStatus: fromState,
          occurredAt: nowIso,
        },
        session,
      });
      collectedEventIds.push(mainEvent.eventId);
    }

    const updatedCtx: TransitionContext = { ...ctx, toState: targetState, doc: updatedDoc };
    if (tDef.outboxEvent && (tDef.outboxEvent.when?.(updatedCtx) ?? true)) {
      const suffix = tDef.outboxEvent.idempotencySuffix
        ? tDef.outboxEvent.idempotencySuffix(updatedCtx)
        : `${oid}:${action}:${idempotencyKey}`;
      const extraEv = await enqueueBusinessEvent({
        tenantId,
        eventKey: tDef.outboxEvent.eventKey,
        idempotencyKey: `${tDef.outboxEvent.eventKey}:${suffix}`,
        payload: tDef.outboxEvent.buildPayload(updatedCtx),
        session,
      });
      collectedEventIds.push(extraEv.eventId);
    }

    // 8. Append immutable doc_audits record + idempotency receipt sequentially inside same session.
    const changedFields = [def.statusField, ...Object.keys(extraSet).filter((k) => k !== def.statusField)];
    const auditDocs = await DocumentAudit.create(
      [
        {
          tenantId,
          docType,
          docId: oid,
          ...(docNumber ? { docNumber } : {}),
          action,
          fromState,
          toState: targetState,
          actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          ...(approvedBy ? { approvedBy: { kind: approvedBy.kind, id: approvedBy.id, ...(approvedBy.name ? { name: approvedBy.name } : {}) } } : {}),
          ...(proposalId ? { proposalId } : {}),
          ...(reason ? { reason } : {}),
          idempotencyKey,
          eventIds: collectedEventIds.map((eid) => new mongoose.Types.ObjectId(eid)),
          changedFields,
          ...auditExtra,
        },
      ],
      { session: session ?? undefined },
    );
    const createdAudit = auditDocs[0];
    if (notice) {
      await DocumentAudit.create(
        [
          {
            tenantId,
            docType,
            docId: oid,
            ...(docNumber ? { docNumber } : {}),
            action: "self_approval",
            fromState,
            toState: targetState,
            actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
            reason: notice,
            reasonCode: "SOLE_USER",
          },
        ],
        { session: session ?? undefined },
      );
    }

    await DocTransitionRecord.create(
      [
        {
          tenantId,
          docType,
          docId: oid,
          action,
          idempotencyKey,
          toState: tDef.to,
          auditId: createdAudit._id,
          eventIds: collectedEventIds.map((eid) => new mongoose.Types.ObjectId(eid)),
        },
      ],
      { session: session ?? undefined },
    );

    resultDoc = updatedDoc;
    resultAudit = createdAudit.toObject ? createdAudit.toObject() : createdAudit;
    resultEventIds = collectedEventIds;
  });

  if (!resultDoc) {
    throw new KernelError("DOC_NOT_FOUND", `${docType} "${docId}" was not found.`);
  }

  return {
    doc: resultDoc,
    audit: resultAudit!,
    eventIds: resultEventIds,
    deduped,
    ...(notice ? { notice } : {}),
  };
}

export async function availableActions(
  tenantId: string,
  docType: string,
  docId: string,
  actor: KernelActor,
): Promise<{ doc: Record<string, any>; state: string; actions: AvailableAction[] }> {
  const def = getDocType(docType);
  const oid = parseObjectId(docId);

  const doc = await def.model.findOne({ _id: oid, tenantId }).lean<Record<string, any>>();
  if (!doc) {
    throw new KernelError("DOC_NOT_FOUND", `${docType} "${docId}" was not found.`);
  }

  const currentState = String(doc[def.statusField]);
  const actions: AvailableAction[] = [];

  for (const tDef of Object.values(def.transitions)) {
    if (!tDef.from.includes(currentState)) continue;

    let allowed = true;
    let blockedReason: string | undefined;
    let blockedCode: KernelError["code"] | undefined;

    try {
      await assertKernelDocument(tenantId, def, doc, null);
      assertRoleAllowed(def, tDef, actor);
      await checkSod(tenantId, def, tDef, doc, actor, null);
    } catch (err) {
      if (err instanceof KernelError) {
        allowed = false;
        blockedReason = err.message;
        blockedCode = err.code;
      } else {
        throw err;
      }
    }

    actions.push({
      action: tDef.name,
      label: tDef.label ?? tDef.name,
      to: tDef.to,
      requireReason: Boolean(tDef.requireReason),
      allowed,
      ...(blockedReason ? { blockedReason, blockedCode } : {}),
    });
  }

  return { doc, state: currentState, actions };
}

export async function getDocumentTimeline(tenantId: string, docType: string, docId: string) {
  const def = getDocType(docType);
  const oid = parseObjectId(docId);

  const doc = await def.model.findOne({ _id: oid, tenantId }).lean<Record<string, any>>();
  if (!doc) {
    throw new KernelError("DOC_NOT_FOUND", `${docType} "${docId}" was not found.`);
  }

  const audits = await DocumentAudit.find({ tenantId, docType, docId: oid })
    .sort({ createdAt: 1, _id: 1 })
    .lean();

  const eventObjectIds = audits.flatMap((a) => a.eventIds ?? []);
  const events =
    eventObjectIds.length > 0
      ? await AiEvent.find(
          { tenantId, stream: "business", _id: { $in: eventObjectIds } },
          "_id eventKey status attempts deliveredTo createdAt updatedAt seq",
        ).lean()
      : [];

  return { doc, audits, events };
}

/**
 * Resolves a legacy `{ status: targetState }` update into its kernel action name.
 * Throws `409 INVALID_TRANSITION` if `targetState` is unknown or unreachable from `currentState`.
 */
export function translateLegacyTransition(
  docType: string,
  currentState: string,
  targetState: string,
): { action: string; transitionDef: TransitionDef } {
  const def = getDocType(docType);
  const mappedAction = def.legacyStatusMap?.[targetState];
  if (mappedAction && def.transitions[mappedAction]) {
    const tDef = def.transitions[mappedAction];
    if (!tDef.from.includes(currentState)) {
      throw new KernelError(
        "INVALID_TRANSITION",
        `Transition from "${currentState}" to "${targetState}" is not permitted for ${docType}.`,
        { currentState, targetState, action: mappedAction },
      );
    }
    return { action: mappedAction, transitionDef: tDef };
  }

  const candidates = Object.values(def.transitions).filter((t) => t.to === targetState);
  if (candidates.length === 0) {
    throw new KernelError(
      "INVALID_TRANSITION",
      `Unknown or unsupported target status "${targetState}" for ${docType}.`,
      { currentState, targetState },
    );
  }

  const matchingFrom = candidates.find((t) => t.from.includes(currentState));
  if (!matchingFrom) {
    throw new KernelError(
      "INVALID_TRANSITION",
      `Transition from "${currentState}" to "${targetState}" is not permitted for ${docType}.`,
      { currentState, targetState },
    );
  }

  return { action: matchingFrom.name, transitionDef: matchingFrom };
}

