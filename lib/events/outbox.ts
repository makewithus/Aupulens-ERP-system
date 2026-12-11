/**
 * EVT-01 (D31): the business_events outbox write. A module calls enqueueBusinessEvent() with the session of the
 * transaction that changes its document, so the event exists if and only if that transaction commits (a rolled-back
 * transaction leaves no event). The idempotency key is unique per tenant: enqueueing the same key again (a retried
 * request, a transaction retry) returns the existing event and never aborts the caller's transaction. Delivery is
 * the relay's job (relay.ts); a caller that wants it sooner may wakeJob("events-relay") after its commit. Server only.
 */
import type { ClientSession } from "mongoose";
import AiEvent from "@/models/ai/AiEvent";
import { AI_EVENT_STATUS } from "@/lib/constants/statuses";
import { parseBusinessEvent, type ModuleEventV1 } from "./schemas";

export type EnqueueBusinessEventInput = {
  tenantId: string;
  eventKey: string;
  payload: unknown;
  /** Unique per tenant for the logical event, e.g. `invoice.posted:<invoiceId>`. */
  idempotencyKey: string;
  session?: ClientSession | null;
};

export async function enqueueBusinessEvent(input: EnqueueBusinessEventInput): Promise<{ eventId: string; deduped: boolean }> {
  const { tenantId, eventKey, idempotencyKey, session } = input;
  if (!tenantId || !idempotencyKey) throw new Error("enqueueBusinessEvent needs a tenantId and an idempotencyKey.");
  const payload = parseBusinessEvent(eventKey, input.payload);
  const key = { tenantId, stream: "business" as const, dedupeKey: idempotencyKey };
  // Upsert on the unique (tenantId, dedupeKey) index: a duplicate is a no-op, not an E11000 that aborts the transaction.
  const res = await AiEvent.updateOne(
    key,
    { $setOnInsert: { eventKey, payload, status: AI_EVENT_STATUS.PENDING, attempts: 0, nextAttemptAt: new Date(), deliveredTo: [] } },
    { upsert: true, session: session ?? undefined },
  );
  if (res.upsertedId) return { eventId: String(res.upsertedId), deduped: false };
  const existing = await AiEvent.findOne(key, "_id eventKey").session(session ?? null).lean();
  if (!existing) throw new Error(`Business event ${idempotencyKey} was neither written nor found.`);
  if (existing.eventKey !== eventKey) {
    throw new Error(`Idempotency key ${idempotencyKey} is already used by a "${existing.eventKey}" event, not "${eventKey}".`);
  }
  return { eventId: String(existing._id), deduped: true };
}

/**
 * EVT-02..07 (D32): a module lifecycle/posting event (payload v1). The idempotency key is `<eventKey>:<suffix>`; the
 * suffix names the logical transition (e.g. the journal id, or the document id plus its new updatedAt).
 */
export function enqueueModuleEvent(
  tenantId: string,
  eventKey: string,
  suffix: unknown,
  fields: Omit<ModuleEventV1, "version" | "occurredAt" | "documentId" | "journalEntryId"> & { documentId: unknown; journalEntryId?: unknown },
  session?: ClientSession | null,
) {
  const { documentId, journalEntryId, ...rest } = fields;
  const payload: ModuleEventV1 = {
    version: 1,
    ...rest,
    documentId: String(documentId),
    ...(journalEntryId ? { journalEntryId: String(journalEntryId) } : {}),
    occurredAt: new Date().toISOString(),
  };
  return enqueueBusinessEvent({ tenantId, eventKey, payload, idempotencyKey: `${eventKey}:${String(suffix)}`, session });
}

/** Rupees (2-decimal float) to integer paise for event payloads. */
export const toMinor = (rupees: unknown) => Math.round((Number(rupees) || 0) * 100);
