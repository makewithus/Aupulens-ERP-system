/**
 * EVT-01 (D31) on a real disposable replica set: a rolled-back transaction writes no event; the idempotency key is
 * unique per tenant; bad payloads are refused at enqueue and dead-lettered at relay; a relay worker killed mid-batch
 * loses nothing and delivers nothing twice; a failing handler retries with backoff, alone, then dead-letters with one
 * alert. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose, { Schema, type ClientSession } from "mongoose";
import { z } from "zod";
import connectDB from "@/lib/db";
import AiEvent from "@/models/ai/AiEvent";
import PlatformAlert from "@/models/platform/PlatformAlert";
import { BusinessEventSchemaError, defineBusinessEvent } from "@/lib/events/schemas";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { RELAY_MAX_ATTEMPTS, runEventsRelay, type BusinessEvent, type BusinessEventHandler } from "@/lib/events/relay";
import { sweepPendingEvents } from "@/lib/aiRuntime/runtime/eventBus";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-evt01";
const KEY = "test.thing.done";
defineBusinessEvent(KEY, z.object({ docId: z.string(), amountMinor: z.number().int() }));

const Effect: mongoose.Model<{ eventId?: string; handler?: string }> =
  mongoose.models.EvtTestEffect || mongoose.model("EvtTestEffect", new Schema({ eventId: String, handler: String }));
const effect = (handler: string) => async (ev: BusinessEvent, session: ClientSession) => {
  await Effect.create([{ eventId: ev.id, handler }], { session });
};
const enqueue = (n: number, session?: ClientSession) =>
  enqueueBusinessEvent({ tenantId: T, eventKey: KEY, payload: { docId: `d${n}`, amountMinor: n * 100 }, idempotencyKey: `${KEY}:d${n}`, session });
const later = (ms: number) => () => new Date(Date.now() + ms);
const effectsOf = (eventId: string) => Effect.countDocuments({ eventId });

describe.skipIf(!run)("business_events outbox (EVT-01)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([AiEvent.init(), PlatformAlert.init(), Effect.init()]);
  });
  beforeEach(async () => {
    await Promise.all([AiEvent.deleteMany({}), PlatformAlert.deleteMany({}), Effect.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("writes the event only when the caller's transaction commits", async () => {
    const session = await mongoose.startSession();
    await expect(
      session.withTransaction(async () => {
        await enqueue(1, session);
        throw new Error("business write failed");
      }),
    ).rejects.toThrow("business write failed");
    expect(await AiEvent.countDocuments({ stream: "business" })).toBe(0);

    await session.withTransaction(async () => {
      await enqueue(1, session);
    });
    await session.endSession();
    expect(await AiEvent.countDocuments({ stream: "business" })).toBe(1);
  });

  it("dedupes by the per-tenant idempotency key without aborting the transaction", async () => {
    const session = await mongoose.startSession();
    let second!: { eventId: string; deduped: boolean };
    const first = await enqueue(2);
    await session.withTransaction(async () => {
      second = await enqueue(2, session);
    });
    await session.endSession();
    expect(second).toEqual({ eventId: first.eventId, deduped: true });
    expect(await AiEvent.countDocuments({ stream: "business" })).toBe(1);
    // Another tenant may use the same key; a different event key under the same key is refused.
    await enqueueBusinessEvent({ tenantId: "t-other", eventKey: KEY, payload: { docId: "x", amountMinor: 1 }, idempotencyKey: `${KEY}:d2` });
    expect(await AiEvent.countDocuments({ stream: "business" })).toBe(2);
    defineBusinessEvent("test.other.done", z.object({}));
    await expect(enqueueBusinessEvent({ tenantId: T, eventKey: "test.other.done", payload: {}, idempotencyKey: `${KEY}:d2` })).rejects.toThrow(/already used/);
  });

  it("refuses an unknown key or a bad payload at enqueue and writes nothing", async () => {
    await expect(enqueueBusinessEvent({ tenantId: T, eventKey: KEY, payload: { docId: "d", amountMinor: 1.5 }, idempotencyKey: "k1" })).rejects.toBeInstanceOf(BusinessEventSchemaError);
    await expect(enqueueBusinessEvent({ tenantId: T, eventKey: "no.such.event", payload: {}, idempotencyKey: "k2" })).rejects.toBeInstanceOf(BusinessEventSchemaError);
    expect(await AiEvent.countDocuments({})).toBe(0);
  });

  it("a worker killed mid-batch loses nothing and delivers nothing twice", async () => {
    const ids = [(await enqueue(1)).eventId, (await enqueue(2)).eventId, (await enqueue(3)).eventId];
    let reached!: () => void;
    const hung = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const killed: BusinessEventHandler = {
      id: "h",
      eventKeys: [KEY],
      handle: async (ev, session) => {
        await effect("h")(ev, session);
        if (ev.id === ids[1]) {
          reached();
          await gate; // the process "dies" here: its transaction never commits while the lease runs out
        }
      },
    };
    const workerA = runEventsRelay({ owner: "A", leaseMs: 1_000, handlers: [killed] });
    await hung;

    const b = await runEventsRelay({ owner: "B", now: later(60_000), handlers: [{ id: "h", eventKeys: [KEY], handle: effect("h") }] });
    expect(b).toMatchObject({ claimed: 2, delivered: 2 });

    release(); // the zombie wakes up: it must not commit
    const a = await workerA;
    expect(a.delivered).toBe(1);
    expect(a.lostLeases).toBe(1);

    for (const id of ids) expect(await effectsOf(id)).toBe(1);
    const rows = await AiEvent.find({ _id: { $in: ids } }).lean();
    expect(rows.every((r) => r.status === "processed" && r.deliveredTo?.join() === "h" && r.leaseOwner == null)).toBe(true);
    expect((await runEventsRelay({ now: later(3_600_000), handlers: [killed] })).claimed).toBe(0);
  });

  it("retries only the failed handler with backoff, then dead-letters with one alert", async () => {
    const { eventId } = await enqueue(5);
    const failing: BusinessEventHandler = { id: "bad", eventKeys: [KEY], handle: async () => { throw new Error("downstream down"); } };
    const handlers = [{ id: "ok", eventKeys: [KEY], handle: effect("ok") }, failing];

    let t = Date.now();
    const first = await runEventsRelay({ now: () => new Date(t), handlers });
    expect(first.retried).toBe(1);
    const row = await AiEvent.findById(eventId).lean();
    expect(row).toMatchObject({ status: "failed", attempts: 1, deliveredTo: ["ok"], lastError: "downstream down" });
    expect(row!.nextAttemptAt!.getTime()).toBeGreaterThan(t);
    expect((await runEventsRelay({ now: () => new Date(t), handlers })).claimed).toBe(0); // backoff holds

    for (let i = 2; i <= RELAY_MAX_ATTEMPTS; i += 1) {
      t += 2 * 3_600_000;
      await runEventsRelay({ now: () => new Date(t), handlers });
    }
    expect(await AiEvent.findById(eventId).lean()).toMatchObject({ status: "dead_letter", attempts: RELAY_MAX_ATTEMPTS });
    expect(await effectsOf(eventId)).toBe(1); // the healthy handler ran once across all retries
    expect((await runEventsRelay({ now: () => new Date(t + 86_400_000), handlers })).claimed).toBe(0);
    expect(await PlatformAlert.countDocuments({ alertType: "business_event_dead_letter", tenantId: T, "metadata.eventId": eventId })).toBe(1);
  });

  it("dead-letters a stored payload that no longer parses at once, without calling handlers", async () => {
    const [bad] = await AiEvent.create([{ tenantId: T, stream: "business", eventKey: KEY, dedupeKey: "bad", payload: { docId: 7 }, nextAttemptAt: new Date(), deliveredTo: [] }]);
    const s = await runEventsRelay({ handlers: [{ id: "h", eventKeys: [KEY], handle: effect("h") }] });
    expect(s.deadLettered).toBe(1);
    expect(await AiEvent.findById(bad._id).lean()).toMatchObject({ status: "dead_letter", attempts: 1 });
    expect(await Effect.countDocuments({})).toBe(0);
    expect(await PlatformAlert.countDocuments({ alertType: "business_event_dead_letter" })).toBe(1);
  });

  it("the AI runtime sweep leaves business rows to the relay", async () => {
    const { eventId } = await enqueue(9);
    await sweepPendingEvents();
    expect(await AiEvent.findById(eventId).lean()).toMatchObject({ status: "pending", attempts: 0 });
  });
});
