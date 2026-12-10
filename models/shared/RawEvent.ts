import mongoose, { Model, Schema } from "mongoose";

/**
 * §64.5 `raw_events` (INT-02): every verified inbound provider event, stored before the webhook is acknowledged.
 * Unique (tenantId, connectionId, dedupeKey) makes a redelivery a no-op (AC-INT-02a). The body is encrypted
 * in the body store (`lib/connect/bodyStore.ts`) and referenced by `bodyRef`. Never updated except the status
 * fields the worker owns (INT-03); the hooks below refuse anything else.
 */
export const RAW_EVENT_STATUSES = ["received", "normalized", "posted", "parked", "ignored", "failed", "dead"] as const;
export type RawEventStatus = (typeof RAW_EVENT_STATUSES)[number];
/** The only fields that change after insert. */
export const RAW_EVENT_MUTABLE = new Set(["status", "attempts", "nextAttemptAt", "lastError", "canonicalIds", "leaseOwner", "leaseUntil", "updatedAt"]);

export interface IRawEvent {
  tenantId: string;
  /** Entity scope is the tenant until connections carry an entity (INT-05). */
  entityId: string;
  connectionId: mongoose.Types.ObjectId;
  provider: string;
  connectorVersion: string;
  dedupeKey: string;
  providerEventId: string | null;
  eventType: string;
  objectType: string | null;
  objectId: string | null;
  receivedAt: Date;
  /** webhook: the body is the delivery; poll: one ProviderObject read from the provider's API (§64.8); file: one
   *  ProviderObject from an uploaded, balanced statement (INT-10). */
  origin: "webhook" | "poll" | "file";
  signature: { verdict: "valid" };
  /** The manifest's keepHeaders only; never signature or auth headers. */
  headers: Record<string, string>;
  bodyRef: string;
  /** sha256 of the exact body bytes. */
  bodyDigest: string;
  status: RawEventStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastError: string | null;
  canonicalIds: string[];
  /** INT-03 worker lease: who holds the event and until when (an expired lease is free to take). */
  leaseOwner: string | null;
  leaseUntil: Date | null;
}

const RawEventSchema = new Schema<IRawEvent>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: "Connection", required: true },
    provider: { type: String, required: true },
    connectorVersion: { type: String, required: true },
    dedupeKey: { type: String, required: true },
    providerEventId: { type: String, default: null },
    eventType: { type: String, required: true },
    objectType: { type: String, default: null },
    objectId: { type: String, default: null },
    receivedAt: { type: Date, required: true },
    origin: { type: String, enum: ["webhook", "poll", "file"], default: "webhook" },
    signature: { verdict: { type: String, enum: ["valid"], required: true } },
    headers: { type: Schema.Types.Mixed, default: {} },
    bodyRef: { type: String, required: true },
    bodyDigest: { type: String, required: true },
    status: { type: String, enum: RAW_EVENT_STATUSES, required: true, default: "received" },
    attempts: { type: Number, required: true, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    lastError: { type: String, default: null },
    canonicalIds: { type: [String], default: [] },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { timestamps: true, collection: "raw_events", minimize: false },
);

RawEventSchema.index({ tenantId: 1, connectionId: 1, dedupeKey: 1 }, { unique: true });
RawEventSchema.index({ status: 1, nextAttemptAt: 1 }); // the INT-03 worker's queue scan
RawEventSchema.index({ tenantId: 1, connectionId: 1, receivedAt: -1 });

/** Field roots an update changes on an existing document ($set.a.b → a; $setOnInsert never changes one). */
export function updatedRoots(update: Record<string, unknown> | unknown[] | null): string[] {
  if (!update || Array.isArray(update)) return ["<pipeline>"];
  return Object.entries(update)
    .filter(([k]) => k !== "$setOnInsert")
    .flatMap(([k, v]) => (k.startsWith("$") ? Object.keys((v as object) ?? {}) : [k]))
    .map((p) => p.split(".")[0]);
}

function refuseImmutable(this: mongoose.Query<unknown, unknown>) {
  const bad = updatedRoots(this.getUpdate() as Record<string, unknown>).filter((r) => !RAW_EVENT_MUTABLE.has(r));
  if (bad.length) throw new Error(`RAW_EVENT_IMMUTABLE: raw_events change only their status fields, not ${bad.join(", ")}.`);
}
RawEventSchema.pre(["updateOne", "updateMany", "findOneAndUpdate"], refuseImmutable);
RawEventSchema.pre(["replaceOne", "findOneAndReplace"], function () {
  throw new Error("RAW_EVENT_IMMUTABLE: raw_events are never replaced.");
});
RawEventSchema.pre("save", function () {
  if (this.isNew) return;
  const bad = this.modifiedPaths().map((p) => p.split(".")[0]).filter((r) => !RAW_EVENT_MUTABLE.has(r));
  if (bad.length) throw new Error(`RAW_EVENT_IMMUTABLE: raw_events change only their status fields, not ${[...new Set(bad)].join(", ")}.`);
});

const RawEvent: Model<IRawEvent> = (mongoose.models.RawEvent as Model<IRawEvent>) || mongoose.model<IRawEvent>("RawEvent", RawEventSchema);
export default RawEvent;
