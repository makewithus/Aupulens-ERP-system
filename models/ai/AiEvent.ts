import mongoose, { Schema, Document, Model } from "mongoose";
import {
  AI_EVENT_STATUS_VALUES,
  AI_EVENT_STATUS,
  type AiEventStatus,
} from "@/lib/constants/statuses";

/**
 * The AI runtime's event outbox (docs/ai/BRIEF-01-FOUNDATION.md Part 2.5).
 *
 * No internal domain-event bus existed anywhere in this codebase before this
 * (verified — see docs/ai/SYSTEM_INVENTORY.md). emitEvent() writes a row here
 * and attempts inline dispatch in the same request (there is no persistent
 * worker to rely on — Vercel Cron only). Anything left `pending`/`failed`
 * after inline dispatch is drained by app/api/cron/ai/runtime-sweep on an
 * hourly schedule, with a retry cap before `dead_letter`.
 *
 * EVT-01 (D31): rows with `stream: "business"` are the `business_events`
 * outbox. They are written only by enqueueBusinessEvent() (lib/events/outbox.ts,
 * in the caller's transaction, zod-validated, `dedupeKey` = the caller's
 * per-tenant idempotency key) and delivered only by the leased relay
 * (lib/events/relay.ts, scheduler job `events-relay`); the AI runtime's
 * emitEvent/dispatchEvent/sweep never touch them. AI rows have no `stream`.
 */

export interface IAiEvent extends Document {
  tenantId: string;
  eventKey: string;
  payload: Record<string, unknown>;
  status: AiEventStatus;
  /** Optional caller-supplied key to prevent duplicate emission of the same logical event. */
  dedupeKey?: string;
  attempts: number;
  lastError?: string;
  processedAt?: Date;
  /** EVT-01: "business" marks a business_events outbox row; absent on AI runtime events. */
  stream?: "business";
  nextAttemptAt?: Date;
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  /** Handler ids already delivered, each recorded in the handler's own transaction. */
  deliveredTo?: string[];
  /** EXP-03: the change-feed position, given after commit by sequenceBusinessEvents (lib/export/changes.ts). */
  feedSeq?: number;
  createdAt: Date;
  updatedAt: Date;
}

const AiEventSchema: Schema<IAiEvent> = new Schema(
  {
    tenantId: { type: String, required: true, index: true },
    eventKey: { type: String, required: true, index: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: AI_EVENT_STATUS_VALUES, default: AI_EVENT_STATUS.PENDING },
    dedupeKey: { type: String },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
    processedAt: { type: Date },
    stream: { type: String, enum: ["business"] },
    nextAttemptAt: { type: Date },
    leaseOwner: { type: String, default: undefined },
    leaseUntil: { type: Date, default: undefined },
    deliveredTo: { type: [String], default: undefined },
    feedSeq: { type: Number },
  },
  { timestamps: true },
);

// `sparse: true` on a COMPOUND index only excludes a document when EVERY
// indexed field is missing — since tenantId/eventKey are always present,
// sparse never actually excludes an event with no dedupeKey, so two such
// events for the same {tenantId, eventKey} both index as dedupeKey: null
// and collide on the unique constraint (found live: ai-runtime-sweep
// failing every hour with "E11000 duplicate key... dedupeKey: null" for
// callers that emit ai.sweep.hourly with no dedupeKey, e.g.
// lib/aiRuntime/closeReadiness/compute.ts). A partial index is the correct
// primitive for "unique only when this field is actually provided" — a
// document missing dedupeKey is excluded from the index entirely, so any
// number of them can coexist for the same tenantId+eventKey.
AiEventSchema.index(
  { tenantId: 1, eventKey: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $exists: true } } },
);
AiEventSchema.index({ status: 1, createdAt: 1 });
// EVT-01: one business event per tenant per idempotency key, whatever its eventKey.
AiEventSchema.index({ tenantId: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { stream: "business" } });
AiEventSchema.index({ stream: 1, status: 1, nextAttemptAt: 1 }, { partialFilterExpression: { stream: "business" } });
// EXP-03: the change feed reads by feed position; unsequenced rows are found as feedSeq: null.
AiEventSchema.index({ tenantId: 1, stream: 1, feedSeq: 1 }, { partialFilterExpression: { stream: "business" } });

const AiEvent: Model<IAiEvent> =
  (mongoose.models.AiEvent as Model<IAiEvent>) ||
  mongoose.model<IAiEvent>("AiEvent", AiEventSchema);

export default AiEvent;
