import type mongoose from "mongoose";
import type { ClientSession } from "mongoose";
import type { DocumentEngine } from "@/lib/platform/documentEngine";

/**
 * PLT-05 (CM03 pp. 7-9, 26-34): shared document kernel types.
 * Server-side contracts for state machines, segregation of duties, period locks,
 * immutable doc_audits, and idempotent outbox-coupled transitions.
 */

export type ActorKind = "user" | "agent" | "system";

// Lives in the leaf kernel types module to avoid circular TDZ when defs.ts runs registerCoreDocTypes() at load time.
export const INVENTORY_TRANSFER_ROLES = [
  "inventory",
  "procurement",
  "warehouse",
  "manufacturing",
  "finance",
  "admin",
  "master-admin",
];

/** Who runs quotes and turns requisitions into orders. */
export const BUYER_ROLES = ["admin", "master-admin", "manager", "finance", "accountant", "procurement", "buyer"];

/** Payroll holds everyone's pay: only these roles see or prepare a run. */
export const HR_PAYROLL_ROLES = ["master-admin", "admin", "hr", "finance"];
/** Posting the payroll journal and paying it out. */
export const PAYROLL_PAYOUT_ROLES = ["master-admin", "admin", "finance"];

export interface KernelActor {
  kind: ActorKind;
  id: string;
  role?: string;
  name?: string;
}

export type KernelErrorCode =
  | "DOC_TYPE_UNKNOWN"
  | "DOC_NOT_FOUND"
  | "ACTION_UNKNOWN"
  | "STATE_FIELD"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "INVALID_TRANSITION"
  | "STATE_CHANGED"
  | "FORBIDDEN"
  | "SOD_VIOLATION"
  | "CONFLICT"
  | "PERIOD_CLOSED"
  | "VALIDATION_ERROR"
  | "ENGINE_MISMATCH"
  | "GUARD_FAILED";

const ERROR_STATUS: Record<KernelErrorCode, number> = {
  DOC_TYPE_UNKNOWN: 404,
  DOC_NOT_FOUND: 404,
  ACTION_UNKNOWN: 404,
  STATE_FIELD: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  INVALID_TRANSITION: 409,
  STATE_CHANGED: 409,
  FORBIDDEN: 403,
  SOD_VIOLATION: 403,
  CONFLICT: 409,
  ENGINE_MISMATCH: 409,
  PERIOD_CLOSED: 422,
  VALIDATION_ERROR: 422,
  GUARD_FAILED: 422,
};

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: KernelErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "KernelError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = details;
  }

  toBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export interface SodRule {
  /** Prior actions on this document (or legacy createdBy) whose actor cannot execute this transition. */
  notSameActorAs: string[];
  message?: string;
  /** Set: the tenant's only active user may act alone. They see this notice and a `self_approval` audit row is written. */
  soleUserNotice?: string;
}

export type KernelPeriodModule = "accountant" | "sales" | "purchases" | "banking";

export interface PeriodCheckConfig {
  module?: KernelPeriodModule | ((doc: Record<string, any>) => KernelPeriodModule);
  checkFiscalYear?: boolean;
  getDate: (doc: Record<string, any>, payload?: Record<string, unknown>) => Date | string | null | undefined;
}

export interface TransitionContext {
  tenantId: string;
  docType: string;
  action: string;
  doc: Record<string, any>;
  previousState: string;
  toState: string;
  actor: KernelActor;
  approvedBy?: KernelActor;
  proposalId?: string;
  reason?: string;
  payload?: Record<string, unknown>;
  session: ClientSession | null;
  afterCommit: Array<() => Promise<void> | void>;
}

export interface OutboxEventHook {
  eventKey: string;
  buildPayload: (ctx: TransitionContext) => unknown;
  idempotencySuffix?: (ctx: TransitionContext) => string;
  /** Send the event only when this holds for the finished transition. */
  when?: (ctx: TransitionContext) => boolean;
}

export interface TransitionDef {
  name: string;
  label?: string;
  from: readonly string[];
  to: string;
  /** Omitted: the document type's `roles`, else any authenticated tenant user (system actors excluded). */
  roles?: readonly string[];
  sod?: SodRule;
  requireReason?: boolean;
  /** PLT-14: an agent always stops for a person here; no AI policy can lower it. */
  checkpoint?: "always";
  periodCheck?: PeriodCheckConfig;
  guard?: (ctx: TransitionContext) => Promise<void> | void;
  /** Runs inside the transition transaction; may return additional `$set` fields to persist atomically. */
  effects?: (ctx: TransitionContext) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  outboxEvent?: OutboxEventHook;
}

export interface DocTypeDef {
  type: string;
  model: mongoose.Model<any>;
  statusField: string;
  initialState: string;
  states: readonly string[];
  /** Who may list, read, create, edit and act on this type (a transition's own `roles` win). Omitted: any tenant user. */
  roles?: readonly string[];
  editableFields: readonly string[];
  /** Extra fields to block in PATCH besides standard status/state keys. */
  stateFieldsToReject?: readonly string[];
  /** States in which generic PATCH field edits are disallowed (use an explicit action instead). */
  immutableStates?: readonly string[];
  getDocNumber?: (doc: Record<string, any>) => string | undefined;
  defaultPeriodCheck?: PeriodCheckConfig;
  /** I-31: the engine a document belongs to. Omitted: its `engine` stamp. The kernel refuses to move a legacy document. */
  engineOf?: (doc: Record<string, any>, ctx: { tenantId: string; session: ClientSession | null }) => Promise<DocumentEngine>;
  beforeCreate?: (
    input: Record<string, unknown>,
    ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  beforePatch?: (
    patch: Record<string, unknown>,
    existing: Record<string, any>,
    ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  transitions: Record<string, TransitionDef>;
  /** Optional explicit map from target state -> action name for legacy PUT/PATCH {status} adapters. */
  legacyStatusMap?: Record<string, string>;
}

export interface CreateDocumentInput {
  tenantId: string;
  docType: string;
  data: Record<string, unknown>;
  actor: KernelActor;
  idempotencyKey?: string;
  proposalId?: string;
  /** PLT-14: run inside the caller's transaction (applyAsAgent's preview check). */
  session?: ClientSession | null;
  afterCommit?: Array<() => Promise<void> | void>;
  /** PLT-14: extra doc_audits fields (`agent`, `undoOf`, `reasonCode`). */
  auditExtra?: Record<string, unknown>;
}

export interface PatchDocumentInput {
  tenantId: string;
  docType: string;
  docId: string;
  patch: Record<string, unknown>;
  actor: KernelActor;
  session?: ClientSession | null;
}

export interface TransitionDocumentInput {
  tenantId: string;
  docType: string;
  docId: string;
  action: string;
  actor: KernelActor;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  reason?: string;
  approvedBy?: KernelActor;
  proposalId?: string;
  /** Internal flag for legacy module routes whose existing EVT-02..07 outbox contracts emit only the module key. */
  skipDocTransitionEvent?: boolean;
  /** PLT-14: extra doc_audits fields (`agent`, `undoOf`, `reasonCode`). */
  auditExtra?: Record<string, unknown>;
  session?: ClientSession | null;
  afterCommit?: Array<() => Promise<void> | void>;
}

export interface AvailableAction {
  action: string;
  label: string;
  to: string;
  requireReason: boolean;
  allowed: boolean;
  blockedReason?: string;
  blockedCode?: KernelErrorCode;
}

