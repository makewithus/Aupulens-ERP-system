/**
 * EVT-01 (D31): the business_events relay (scheduler job `events-relay`). Takes due outbox rows one at a time under
 * a lease, as the Connect worker does (INT-03). Each handler runs in its own transaction that also records its id in
 * `deliveredTo`, and that record is a write conditioned on still holding the lease, so:
 *  - a worker killed mid-batch loses nothing: its lease expires and the next worker takes the row;
 *  - nothing is delivered twice: a handler already in `deliveredTo` is skipped, and a worker that lost its lease
 *    cannot commit (its transaction aborts with the handler's writes).
 * Handlers must write only through the session they are given. A failure retries with exponential backoff; after
 * RELAY_MAX_ATTEMPTS, or at once for a stored payload that no longer parses, the row is `dead_letter` and a
 * PlatformAlert is raised. Server only.
 */
import crypto from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import connectDB from "@/lib/db";
import AiEvent, { type IAiEvent } from "@/models/ai/AiEvent";
import { emitPlatformAlert } from "@/lib/platform/alerts/emit";
import { AI_EVENT_STATUS, PLATFORM_ALERT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";
import { BusinessEventSchemaError, parseBusinessEvent } from "./schemas";

export const RELAY_MAX_ATTEMPTS = 8;
export const RELAY_LEASE_MS = 5 * 60_000;
/** Retry n (1-based) waits 1, 2, 4 … minutes, at most 1 hour. */
export const relayBackoffMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
export const deadLetterKey = (id: unknown) => `business-event-dead:${String(id)}`;

export type BusinessEvent = { id: string; tenantId: string; eventKey: string; idempotencyKey: string; payload: Record<string, unknown>; createdAt: Date };
export type BusinessEventHandler = {
  /** Stable id; it is stored in `deliveredTo`, so renaming a handler re-delivers. */
  id: string;
  eventKeys: string[];
  handle: (event: BusinessEvent, session: ClientSession) => Promise<void>;
};

const HANDLERS: BusinessEventHandler[] = [];
export function registerBusinessEventHandler(handler: BusinessEventHandler): void {
  if (HANDLERS.some((h) => h.id === handler.id)) return;
  HANDLERS.push(handler);
}

class LeaseLostError extends Error {}
type Leased = IAiEvent & { _id: mongoose.Types.ObjectId };

const QUEUED = [AI_EVENT_STATUS.PENDING, AI_EVENT_STATUS.FAILED, AI_EVENT_STATUS.PROCESSING];

/** Takes the next due row under a lease (a `processing` row whose lease expired is a crashed worker's); counts the attempt. */
export async function claimNextBusinessEvent(owner: string, now: Date, leaseMs = RELAY_LEASE_MS): Promise<Leased | null> {
  return AiEvent.findOneAndUpdate(
    { stream: "business", status: { $in: QUEUED }, nextAttemptAt: { $lte: now }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { status: AI_EVENT_STATUS.PROCESSING, leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, new: true },
  ).lean<Leased>();
}

async function finish(id: unknown, owner: string, set: Record<string, unknown>): Promise<boolean> {
  const res = await AiEvent.updateOne({ _id: id, leaseOwner: owner }, { $set: { ...set, leaseOwner: null, leaseUntil: null } });
  return res.modifiedCount === 1;
}

export type RelaySummary = { claimed: number; delivered: number; retried: number; deadLettered: number; lostLeases: number };

export async function runEventsRelay(
  opts: { owner?: string; limit?: number; budgetMs?: number; leaseMs?: number; now?: () => Date; handlers?: BusinessEventHandler[] } = {},
): Promise<RelaySummary> {
  await connectDB();
  const owner = opts.owner ?? `events-relay:${crypto.randomUUID()}`;
  const now = opts.now ?? (() => new Date());
  const handlers = opts.handlers ?? HANDLERS;
  const started = Date.now();
  const s: RelaySummary = { claimed: 0, delivered: 0, retried: 0, deadLettered: 0, lostLeases: 0 };

  while (s.claimed < (opts.limit ?? 500) && Date.now() - started < (opts.budgetMs ?? 50_000)) {
    const ev = await claimNextBusinessEvent(owner, now(), opts.leaseMs);
    if (!ev) break;
    s.claimed += 1;
    let set: Record<string, unknown>;
    let dead = false;
    try {
      const event: BusinessEvent = {
        id: String(ev._id),
        tenantId: ev.tenantId,
        eventKey: ev.eventKey,
        idempotencyKey: ev.dedupeKey!,
        payload: parseBusinessEvent(ev.eventKey, ev.payload),
        createdAt: ev.createdAt,
      };
      const done = new Set(ev.deliveredTo ?? []);
      for (const h of handlers) {
        const matches = h.eventKeys.includes("*") || h.eventKeys.includes(ev.eventKey);
        if (!matches || done.has(h.id)) continue;
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            await h.handle(event, session);
            const mark = await AiEvent.updateOne({ _id: ev._id, leaseOwner: owner }, { $addToSet: { deliveredTo: h.id } }, { session });
            if (mark.matchedCount !== 1) throw new LeaseLostError(`Lost the lease on ${event.id}.`);
          });
        } finally {
          await session.endSession();
        }
      }
      set = { status: AI_EVENT_STATUS.PROCESSED, processedAt: new Date(), lastError: null };
    } catch (e) {
      if (e instanceof LeaseLostError) {
        s.lostLeases += 1;
        continue;
      }
      const lastError = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
      dead = e instanceof BusinessEventSchemaError || ev.attempts >= RELAY_MAX_ATTEMPTS;
      set = dead
        ? { status: AI_EVENT_STATUS.DEAD_LETTER, lastError }
        : { status: AI_EVENT_STATUS.FAILED, lastError, nextAttemptAt: new Date(now().getTime() + relayBackoffMs(ev.attempts)) };
    }
    if (!(await finish(ev._id, owner, set))) {
      s.lostLeases += 1;
      continue;
    }
    if (set.status === AI_EVENT_STATUS.PROCESSED) s.delivered += 1;
    else if (!dead) s.retried += 1;
    else {
      s.deadLettered += 1;
      await emitPlatformAlert({
        tenantId: ev.tenantId,
        alertType: PLATFORM_ALERT_TYPE.BUSINESS_EVENT_DEAD_LETTER,
        severity: PLATFORM_SEVERITY.ERROR,
        message: `Business event "${ev.eventKey}" (${ev.dedupeKey}) stopped after ${ev.attempts} attempt(s): ${String(set.lastError)}`,
        metadata: { dedupeKey: deadLetterKey(ev._id), eventId: String(ev._id), eventKey: ev.eventKey, attempts: ev.attempts },
      });
    }
  }
  return s;
}
