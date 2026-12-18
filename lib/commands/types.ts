import type mongoose from "mongoose";
import type { FinancePermission } from "@/lib/platform/access/permissions";

/**
 * PRD §70 / FTG §70 Core Contract Types (DAA-01..06).
 * Stage 7 modules attach their commands per wave; Track B ships `finance`, `admin`, `ask`.
 */

export type CommandModule =
  | "finance"
  | "admin"
  | "ask"
  | "sales"
  | "procurement"
  | "inventory"
  | "manufacturing"
  | "hr"
  | "crm"
  | "logistics"
  | "projects";

export type SlotType =
  | "party"
  | "item"
  | "employee"
  | "bank_account"
  | "account"
  | "money"
  | "quantity"
  | "date"
  | "period"
  | "tax_words"
  | "dimension"
  | "document"
  | "text"
  | "selector";

export type UndoClass = "U1" | "U2" | "U3" | "U4" | "U5" | "U6" | "U7" | "U8";

export interface SlotSpec {
  name: string;
  type: SlotType;
  required: boolean;
  description?: string;
  defaultText?: string;
  filter?: {
    partyRole?: string;
    accountClasses?: string[];
    bankOnly?: boolean;
    disallowControl?: boolean;
    selectorOptions?: string[];
  };
}

export interface CandidateOption {
  id: string;
  label: string;
  score: number;
  meta?: Record<string, unknown>;
}

export type ResolutionRung = "context" | "identifier" | "exact" | "alias" | "fuzzy";
export type ResolutionStatus = "resolved" | "ambiguous" | "missing" | "invalid";

export interface Resolution {
  slot: string;
  type: SlotType;
  status: ResolutionStatus;
  rawText?: string | null;
  value?: unknown;
  targetId?: string;
  label?: string;
  score?: number;
  rung?: ResolutionRung;
  candidates?: CandidateOption[];
  errorCode?: string;
  errorDetail?: string;
}

export interface Question {
  id: string;
  slot: string;
  kind: "pick" | "input" | "confirm" | "open_form";
  prompt: string;
  options?: CandidateOption[];
  targetHref?: string;
}

export interface CommandCheck {
  code: string;
  severity: "info" | "warn" | "block";
  message: string;
  detail?: string;
}

export interface MasterSnapshot {
  tenantId: string;
  actor: {
    id: string;
    name?: string;
    role: string;
    permissions?: string[];
  };
  now: Date;
  accounts: Array<Record<string, any>>;
  parties: Array<Record<string, any>>;
  openBills?: Array<Record<string, any>>;
  openInvoices?: Array<Record<string, any>>;
}

export interface ResolvedCommand {
  commandId: string;
  tenantId: string;
  resolutions: Record<string, Resolution>;
  slots: Record<string, Resolution>;
  screenContext?: Record<string, unknown>;
  confidence: number;
}

/** What a settlement changed on one bill/invoice, kept on the run so Undo can put it back (F32). */
export interface AllocationDelta {
  invoiceId: string;
  settleMinor: number;
  residualBeforeMinor: number;
  paymentStateBefore: string;
}

export interface DraftPreviewLine {
  accountId: string;
  accountCode?: string;
  accountName: string;
  debitMinor: number;
  creditMinor: number;
  partnerId?: string;
  partyName?: string;
  narration?: string;
}

export interface DraftResult {
  draft: Record<string, unknown>;
  event?: {
    type: string;
    version?: number;
    docId: string;
    docNumber?: string;
    occurredAt: Date;
    module?: string;
    payload: Record<string, unknown>;
    actors?: {
      requestedBy?: { kind: "user" | "agent" | "system"; id: string; name?: string; role?: string; permissions?: string[] };
      approvedBy?: { kind: "user" | "agent" | "system"; id: string; name?: string; role?: string; permissions?: string[] };
    };
  };
  readOnlyAnswer?: {
    answer: string;
    citations?: Array<Record<string, unknown>>;
    data?: unknown;
  };
  lines?: DraftPreviewLine[];
  checks?: CommandCheck[];
  /** Set when the builder cannot decide from master data: nothing is drafted until a person answers (DEC-DA-03). */
  questions?: Question[];
  subject: { type: string; id: string; label: string };
  amountMinor?: number;
  undoPlan?: {
    undoClass: UndoClass;
    action: string;
    docType?: string;
    targetId?: string;
    meta?: Record<string, unknown>;
  };
  /** Optional DB write performed strictly inside execute() once approved/gates pass. */
  executePost?: (ctx: {
    tenantId: string;
    actor: { id: string; name?: string; role: string; permissions?: string[] };
    runId: string;
    idempotencyKey: string;
    session: mongoose.ClientSession | null;
  }) => Promise<{
    docType: string;
    docId: string;
    entryIds?: mongoose.Types.ObjectId[];
    allocations?: AllocationDelta[];
    summary?: Record<string, unknown>;
  }>;
}

export interface CommandDefinition {
  id: string;
  module: CommandModule;
  kind: "write" | "read" | "navigate";
  version: number;
  permission: FinancePermission | string;
  slots: SlotSpec[];
  build: (r: ResolvedCommand, snap: MasterSnapshot) => Promise<DraftResult> | DraftResult;
  eventType?: string;
  sensitivity: "routine" | "sensitive";
  undoClass: UndoClass;
  confidenceThreshold: number;
  formHref: string;
  examples: string[];
}

export interface IntentFrameSlot {
  name: string;
  text: string | null;
  start: number | null;
  end: number | null;
}

export interface IntentFrameCommand {
  commandId: string;
  slots: IntentFrameSlot[];
  stepRefs: Array<{ slot: string; step: number; field: string }>;
}

export interface IntentFrame {
  commands: IntentFrameCommand[];
  unsupported: string | null;
}

