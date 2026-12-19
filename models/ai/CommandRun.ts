import mongoose, { Schema, type Document, type Model } from "mongoose";
import type { AllocationDelta } from "@/lib/commands/types";

/**
 * PRD §70 / FTG §70 (DAA-01..06): Persistent CommandRun ledger & audit state for
 * Describe & Approve natural-language transactions across channels (`command_runs`).
 */

export const COMMAND_CHANNELS = ["cmdk", "screen", "voice", "email", "document", "agent"] as const;
export type CommandChannel = (typeof COMMAND_CHANNELS)[number];

export const COMMAND_RUN_STATES = [
  "understanding",
  "asking",
  "proposed",
  "approved",
  "executing",
  "executed",
  "rejected",
  "expired",
  "failed",
  "undone",
] as const;
export type CommandRunState = (typeof COMMAND_RUN_STATES)[number];

export interface ICommandInitiator {
  kind: "user" | "agent" | "rule";
  userId?: mongoose.Types.ObjectId;
  agentId?: string;
  ruleId?: string;
  role?: string;
}

export interface ICommandFrameSlot {
  name: string;
  text: string | null;
  start: number | null;
  end: number | null;
}

export interface ICommandFrameEntry {
  commandId: string;
  slots: ICommandFrameSlot[];
  stepRefs: Array<{ slot: string; step: number; field: string }>;
}

export interface ICommandRun extends Document {
  tenantId: string;
  batchId?: string;
  parentRunId?: mongoose.Types.ObjectId;
  step?: number;
  initiator: ICommandInitiator;
  channel: CommandChannel;
  input: {
    textMasked: string;
    transcriptMasked?: string;
    fileHashes: string[];
    screenContext?: Record<string, unknown>;
  };
  frame: {
    commands: ICommandFrameEntry[];
    unsupported: string | null;
  };
  frameSource: "grammar" | "model" | "rules";
  contractBreaches?: number;
  agreement?: { ok: boolean; diffs?: string[] };
  resolutions: Array<Record<string, unknown>>;
  questions: Array<Record<string, unknown>>;
  resolved?: Record<string, unknown>;
  confidence?: number;
  draft?: Record<string, unknown>;
  event?: Record<string, unknown>;
  preview?: {
    hash?: string;
    lines?: Array<Record<string, unknown>>;
    checks?: Array<Record<string, unknown>>;
    summary?: Record<string, unknown>;
  };
  readback?: string;
  decision?: {
    outcome?: string;
    decidedBy?: mongoose.Types.ObjectId;
    decidedAt?: Date;
    reason?: string;
    edits?: Record<string, unknown>;
  };
  /** Who last set the values (answer or edit); the approver of a sensitive command must be someone else. */
  preparedBy?: mongoose.Types.ObjectId;
  state: CommandRunState;
  result?: {
    docType?: string;
    docId?: string;
    entryIds?: mongoose.Types.ObjectId[];
    allocations?: AllocationDelta[];
    error?: string;
  };
  undo?: {
    undoClass?: string;
    undoneAt?: Date;
    undoneBy?: mongoose.Types.ObjectId;
    reversalEntryIds?: mongoose.Types.ObjectId[];
    reason?: string;
  };
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CommandRunSchema = new Schema<ICommandRun>(
  {
    tenantId: { type: String, required: true, index: true },
    batchId: { type: String },
    parentRunId: { type: Schema.Types.ObjectId, ref: "CommandRun" },
    step: { type: Number },
    initiator: {
      kind: { type: String, enum: ["user", "agent", "rule"], required: true },
      userId: { type: Schema.Types.ObjectId, ref: "User" },
      agentId: { type: String },
      ruleId: { type: String },
      role: { type: String },
    },
    channel: { type: String, enum: COMMAND_CHANNELS, required: true, default: "screen" },
    input: {
      textMasked: { type: String, required: true },
      transcriptMasked: { type: String },
      fileHashes: { type: [String], default: [] },
      screenContext: { type: Schema.Types.Mixed },
    },
    frame: {
      commands: { type: [Schema.Types.Mixed], default: [] },
      unsupported: { type: String, default: null },
    },
    frameSource: { type: String, enum: ["grammar", "model", "rules"], required: true },
    contractBreaches: { type: Number, default: 0 },
    agreement: {
      ok: { type: Boolean },
      diffs: { type: [String] },
    },
    resolutions: { type: Schema.Types.Mixed, default: [] },
    questions: { type: Schema.Types.Mixed, default: [] },
    resolved: { type: Schema.Types.Mixed },
    confidence: { type: Number },
    draft: { type: Schema.Types.Mixed },
    event: { type: Schema.Types.Mixed },
    preview: { type: Schema.Types.Mixed },
    readback: { type: String },
    decision: {
      outcome: { type: String },
      decidedBy: { type: Schema.Types.ObjectId, ref: "User" },
      decidedAt: { type: Date },
      reason: { type: String },
      edits: { type: Schema.Types.Mixed },
    },
    preparedBy: { type: Schema.Types.ObjectId, ref: "User" },
    state: { type: String, enum: COMMAND_RUN_STATES, required: true, default: "understanding" },
    result: {
      docType: { type: String },
      docId: { type: String },
      entryIds: { type: [Schema.Types.ObjectId], default: undefined },
      allocations: { type: [Schema.Types.Mixed], default: undefined } as any,
      error: { type: String },
    },
    undo: {
      undoClass: { type: String },
      undoneAt: { type: Date },
      undoneBy: { type: Schema.Types.ObjectId, ref: "User" },
      reversalEntryIds: { type: [Schema.Types.ObjectId], default: undefined },
      reason: { type: String },
    },
    expiresAt: { type: Date, required: true },
  },
  {
    collection: "command_runs",
    timestamps: true,
  },
);

CommandRunSchema.index({ tenantId: 1, state: 1, createdAt: -1 });
CommandRunSchema.index({ tenantId: 1, batchId: 1 });
CommandRunSchema.index({ tenantId: 1, "result.entryIds": 1 });

const CommandRun: Model<ICommandRun> =
  mongoose.models.CommandRun || mongoose.model<ICommandRun>("CommandRun", CommandRunSchema);

export default CommandRun;

