/**
 * Connect worker (INT-03, interim cron + lease per D18/D19 until Service Bus). Takes due `raw_events` one at a
 * time under a lease (`leaseOwner`, `leaseUntil`), processes them and commits the outcome only while it still
 * holds the lease, so a worker killed mid-batch loses nothing (its lease expires and another worker takes the
 * event) and never commits an event twice (AC-INT-03a). A failure retries with exponential backoff; the 10th
 * failure marks the event dead and raises a PlatformAlert for a person; replay puts it back (AC-INT-03b).
 *
 * The default processor re-reads the stored body, finds the event by its dedupe key, normalizes it and hands
 * the canonical events to the INT-04 posting bridge (`postEvents.ts`: canonical_events by object key, journal,
 * lease check before commit), which says posted, parked or normalized; no canonical meaning → `ignored`.
 * Paused connections are deferred, never processed (the kill switch). Server only.
 */
import crypto from "node:crypto";
import RawEvent, { type IRawEvent, type RawEventStatus } from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import { emitPlatformAlert } from "@/lib/platform/alerts/emit";
import { resolveAlertsForKey } from "@/lib/platform/alerts/conditions";
import { PLATFORM_ALERT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";
import { canonicalEventProblems } from "./canonical";
import { getConnectConnector } from "./connectors";
import { bodyStore } from "./bodyStore";
import { toProviderObject, type ProviderObject } from "./sdk";
import { postCanonicalEvents, type PostingConnection } from "./postEvents";
import { executeChatApproval } from "./chatApprovals";
import { candidateAddresses, knownEmailAddresses } from "./knownEmails";

export const MAX_ATTEMPTS = 10;
export const DEFAULT_LEASE_MS = 5 * 60_000;
const PAUSED_RECHECK_MS = 15 * 60_000;
/** Retry n (1-based) waits 1, 2, 4 … minutes, at most 6 hours. */
export const backoffMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * 3_600_000);

export type LeasedEvent = IRawEvent & { _id: unknown };
export type ProcessOutcome = { status: Extract<RawEventStatus, "normalized" | "ignored" | "posted" | "parked">; canonicalIds?: string[] } | { deferUntil: Date };
export type Processor = (ev: LeasedEvent, ctx: { owner: string }) => Promise<ProcessOutcome>;

const QUEUED: RawEventStatus[] = ["received", "failed"];
const REPLAYABLE: RawEventStatus[] = ["dead", "failed", "parked", "ignored"];
export const deadAlertKey = (id: unknown) => `connect-dead:${String(id)}`;

/** Takes the next due event under a lease; null when nothing is due. */
export async function claimNext(owner: string, now: Date, leaseMs = DEFAULT_LEASE_MS): Promise<LeasedEvent | null> {
  return RawEvent.findOneAndUpdate(
    { status: { $in: QUEUED }, nextAttemptAt: { $lte: now }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs) } },
    { sort: { nextAttemptAt: 1 }, new: true },
  ).lean<LeasedEvent>();
}

/** Commits a change and releases the lease, only if `owner` still holds it; false when the lease was lost. */
export async function finishEvent(id: unknown, owner: string, set: Record<string, unknown>): Promise<boolean> {
  const res = await RawEvent.updateOne({ _id: id, leaseOwner: owner }, { $set: { ...set, leaseOwner: null, leaseUntil: null } });
  return res.modifiedCount === 1;
}

export const normalizeRawEvent: Processor = async (ev, ctx) => {
  const conn = await Connection.findOne({ _id: ev.connectionId, tenantId: ev.tenantId }, "tenantId mode entityId cutoverAt settings").lean<PostingConnection & { entityId: string }>();
  if (!conn) throw new Error("The connection was deleted.");
  if (conn.mode === "paused") return { deferUntil: new Date(Date.now() + PAUSED_RECHECK_MS) };
  const connector = getConnectConnector(ev.provider);
  if (!connector) throw new Error(`No connector ${ev.provider}.`);
  const body = await bodyStore().get(ev.tenantId, ev.bodyRef);
  let obj: ProviderObject | null;
  if (ev.origin === "poll" || ev.origin === "file") obj = JSON.parse(body) as ProviderObject;
  else {
    // Email bodies re-parse with the same server-side address book ingress used (AC-XINT-02b).
    const knownAddresses = connector.manifest.category === "email" ? await knownEmailAddresses(ev.tenantId, candidateAddresses(body)) : undefined;
    const event = connector.parse({ headers: ev.headers ?? {}, body, knownAddresses }).find((e) => connector.dedupeKey(e) === ev.dedupeKey);
    if (!event) throw new Error("The stored body has no event with this dedupe key.");
    obj = toProviderObject(event);
  }
  const canonical = obj ? connector.normalize(obj, { tenantId: ev.tenantId, entityId: conn.entityId, connectionId: String(ev.connectionId) }) : [];
  const problems = canonical.flatMap(canonicalEventProblems);
  if (problems.length) throw new Error(`Invalid canonical event: ${problems.join("; ")}`);
  if (!canonical.length) return { status: "ignored" };
  for (const c of canonical) {
    if (c.type !== "approval.decided") continue;
    const out = await executeChatApproval({ tenantId: ev.tenantId, connectionId: ev.connectionId, eventId: c.source.eventId, fields: c.fields });
    c.fields.execution = `${out.state}: ${out.note}`.slice(0, 500);
  }
  return postCanonicalEvents({ rawEventId: ev._id, owner: ctx?.owner, conn, events: canonical });
};

export type WorkerSummary = { claimed: number; done: number; retried: number; dead: number; deferred: number; lostLeases: number };

export async function runConnectWorker(opts: { owner?: string; limit?: number; budgetMs?: number; leaseMs?: number; now?: () => Date; process?: Processor } = {}): Promise<WorkerSummary> {
  const owner = opts.owner ?? `connect-worker:${crypto.randomUUID()}`;
  const now = opts.now ?? (() => new Date());
  const process = opts.process ?? normalizeRawEvent;
  const started = Date.now();
  const s: WorkerSummary = { claimed: 0, done: 0, retried: 0, dead: 0, deferred: 0, lostLeases: 0 };

  while (s.claimed < (opts.limit ?? 200) && Date.now() - started < (opts.budgetMs ?? 50_000)) {
    const ev = await claimNext(owner, now(), opts.leaseMs);
    if (!ev) break;
    s.claimed += 1;
    let set: Record<string, unknown>;
    let died = false;
    try {
      const out = await process(ev, { owner });
      if ("deferUntil" in out) {
        set = { nextAttemptAt: out.deferUntil };
        s.deferred += 1;
      } else {
        set = { status: out.status, canonicalIds: out.canonicalIds ?? ev.canonicalIds ?? [], lastError: null };
        s.done += 1;
      }
    } catch (e) {
      const attempts = (ev.attempts ?? 0) + 1;
      const lastError = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
      died = attempts >= MAX_ATTEMPTS;
      set = died ? { status: "dead", attempts, lastError } : { status: "failed", attempts, lastError, nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)) };
      if (died) s.dead += 1;
      else s.retried += 1;
    }
    if (!(await finishEvent(ev._id, owner, set))) {
      s.lostLeases += 1;
      continue;
    }
    if (died) {
      await emitPlatformAlert({
        tenantId: ev.tenantId,
        alertType: PLATFORM_ALERT_TYPE.CONNECT_EVENT_DEAD,
        severity: PLATFORM_SEVERITY.ERROR,
        message: `A ${ev.provider} event (${ev.eventType}, ${ev.objectId ?? ev.dedupeKey}) failed ${MAX_ATTEMPTS} times and stopped retrying: ${String(set.lastError)}. Fix the cause, then replay it.`,
        metadata: { dedupeKey: deadAlertKey(ev._id), rawEventId: String(ev._id), connectionId: String(ev.connectionId), provider: ev.provider, replayUrl: `/api/integrations/raw-events/${String(ev._id)}/replay` },
      });
    }
  }
  return s;
}

export class ReplayError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
  }
}

/** A person puts a dead, failed, parked or ignored event back in the queue (attempts reset). */
export async function replayRawEvent(tenantId: string, id: string) {
  const res = await RawEvent.findOneAndUpdate(
    { _id: id, tenantId, status: { $in: REPLAYABLE } },
    { $set: { status: "received", attempts: 0, nextAttemptAt: new Date(), lastError: null, leaseOwner: null, leaseUntil: null } },
    { new: true },
  ).lean<LeasedEvent>();
  if (!res) {
    const exists = await RawEvent.exists({ _id: id, tenantId });
    throw exists ? new ReplayError("RAW_EVENT_NOT_REPLAYABLE", 409, `Only ${REPLAYABLE.join(", ")} events can be replayed.`) : new ReplayError("RAW_EVENT_NOT_FOUND", 404, "Raw event not found.");
  }
  await resolveAlertsForKey(PLATFORM_ALERT_TYPE.CONNECT_EVENT_DEAD, deadAlertKey(id));
  return res;
}
