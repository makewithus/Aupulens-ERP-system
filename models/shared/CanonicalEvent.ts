import mongoose, { Model, Schema } from "mongoose";
import { CANONICAL_TYPES, type CanonicalType } from "@/lib/connect/canonical";

/**
 * §64.5 `canonical_events` (INT-04): one canonical event per provider object and type. `idempotencyKey` is
 * `<provider>:<objectId>:<type>` (§64.8), unique per tenant, so two different deliveries about the same payment
 * (Razorpay `payment.captured` and `order.paid`) post once (AC-INT-04a). Written only by `lib/connect/postEvents.ts`.
 *  - pending: no journal of its own (order, message, bank line, failed payment) or awaiting its consumer.
 *  - posted: `journalIds` hold the journals (or the reversals, for a reversing type).
 *  - parked: a person must act (shadow proposal, missing account, foreign currency); `note` says why.
 *  - reversed: its journals were reversed through the posting engine; never posted again.
 */
export const CANONICAL_STATES = ["pending", "posted", "parked", "excepted", "reversed"] as const;
export type CanonicalState = (typeof CANONICAL_STATES)[number];

export type ProposalLine = { side: "Dr" | "Cr"; account: string; accountId: string | null; amountMinor: number };

export interface ICanonicalEvent {
  tenantId: string;
  entityId: string;
  connectionId: mongoose.Types.ObjectId;
  rawEventId: mongoose.Types.ObjectId;
  type: CanonicalType;
  source: { provider: string; objectType: string; objectId: string; eventId: string | null };
  occurredAt: Date;
  amountMinor: number | null;
  currency: string | null;
  payload: Record<string, unknown>;
  state: CanonicalState;
  journalIds: mongoose.Types.ObjectId[];
  ruleVersion: number | null;
  idempotencyKey: string;
  note: string | null;
  proposal: ProposalLine[];
  createdAt: Date;
  updatedAt: Date;
}

const CanonicalEventSchema = new Schema<ICanonicalEvent>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: "Connection", required: true },
    rawEventId: { type: Schema.Types.ObjectId, ref: "RawEvent", required: true },
    type: { type: String, enum: CANONICAL_TYPES, required: true },
    source: {
      provider: { type: String, required: true },
      objectType: { type: String, required: true },
      objectId: { type: String, required: true },
      eventId: { type: String, default: null },
    },
    occurredAt: { type: Date, required: true },
    amountMinor: { type: Number, default: null, validate: { validator: (v: unknown) => v === null || Number.isSafeInteger(v), message: "amountMinor must be an integer" } },
    currency: { type: String, default: null },
    payload: { type: Schema.Types.Mixed, default: {} },
    state: { type: String, enum: CANONICAL_STATES, required: true, default: "pending" },
    journalIds: [{ type: Schema.Types.ObjectId, ref: "JournalEntry" }],
    ruleVersion: { type: Number, default: null },
    idempotencyKey: { type: String, required: true },
    note: { type: String, default: null },
    proposal: [{ _id: false, side: { type: String, enum: ["Dr", "Cr"] }, account: String, accountId: { type: String, default: null }, amountMinor: Number }],
  },
  { timestamps: true, collection: "canonical_events", minimize: false },
);

CanonicalEventSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });
CanonicalEventSchema.index({ tenantId: 1, connectionId: 1, state: 1, occurredAt: 1 });
CanonicalEventSchema.index({ tenantId: 1, connectionId: 1, "source.objectId": 1 });

const CanonicalEvent: Model<ICanonicalEvent> =
  (mongoose.models.CanonicalEvent as Model<ICanonicalEvent>) || mongoose.model<ICanonicalEvent>("CanonicalEvent", CanonicalEventSchema);
export default CanonicalEvent;
