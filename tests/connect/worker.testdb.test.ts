/**
 * INT-03 (PRD §64.12) on a real disposable MongoDB: AC-INT-03a (a worker killed mid-batch loses no event and
 * commits none twice), AC-INT-03b (10 failures → dead with an alert; replay after the fix processes it once), and
 * the default processor (normalize from the stored body; paused connections deferred). Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import PlatformAlert from "@/models/platform/PlatformAlert";
import { bodyStore } from "@/lib/connect/bodyStore";
import { claimNext, finishEvent, MAX_ATTEMPTS, normalizeRawEvent, runConnectWorker, type LeasedEvent, type Processor } from "@/lib/connect/worker";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int03";
const T0 = new Date("2026-12-10T10:00:00Z");
const at = (ms: number) => () => new Date(T0.getTime() + ms);

let conn: mongoose.Types.ObjectId;
async function rawEvents(n: number, extra: Record<string, unknown> = {}) {
  const docs = Array.from({ length: n }, (_, i) => ({
    tenantId: T, entityId: T, connectionId: conn, provider: "razorpay", connectorVersion: "1.0.0", dedupeKey: `evt:${crypto.randomUUID()}`, providerEventId: `e${i}`,
    eventType: "payment.captured", objectType: "payment", objectId: `pay_${i}`, receivedAt: T0, signature: { verdict: "valid" }, headers: {}, bodyRef: "mongo:x/y", bodyDigest: "d",
    nextAttemptAt: new Date(T0.getTime() + i), ...extra,
  }));
  return (await RawEvent.insertMany(docs)).map((d) => String(d._id));
}

describe.skipIf(!run)("Connect worker (INT-03)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), Connection.init(), PlatformAlert.init()]);
    conn = (await Connection.create({ tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.0.0", name: "rzp", webhookToken: "w".repeat(48), createdBy: new mongoose.Types.ObjectId() }))._id;
  });
  beforeEach(async () => {
    await RawEvent.deleteMany({ tenantId: T });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-03a: killing the worker mid-batch loses no event and commits none twice", async () => {
    const ids = await rawEvents(5);
    const committed = new Map<string, number>();
    const ok: Processor = async () => ({ status: "normalized" });
    const LEASE = 60_000;
    // Worker A takes three events, finishes two, and is killed holding the third.
    const a: Array<LeasedEvent | null> = [];
    for (let i = 0; i < 3; i += 1) a.push(await claimNext("A", at(10)(), LEASE));
    for (const ev of a.slice(0, 2)) if (await finishEvent(ev!._id, "A", { status: "normalized" })) committed.set(String(ev!._id), (committed.get(String(ev!._id)) ?? 0) + 1);
    const killed = a[2] as LeasedEvent;
    const count: Processor = async (ev) => {
      committed.set(String(ev._id), (committed.get(String(ev._id)) ?? 0) + 1);
      return ok(ev, { owner: "B" });
    };
    // Worker B before A's lease expires: takes the two untouched events, not A's.
    expect(await runConnectWorker({ owner: "B", now: at(1_000), leaseMs: LEASE, process: count })).toMatchObject({ claimed: 2, done: 2 });
    expect((await RawEvent.findById(killed._id).lean())!.status).toBe("received");
    // After the lease expires, B takes the killed event.
    expect(await runConnectWorker({ owner: "B", now: at(LEASE + 100), leaseMs: LEASE, process: count })).toMatchObject({ claimed: 1, done: 1 });
    // A wakes up late: its commit is refused.
    expect(await finishEvent(killed._id, "A", { status: "normalized" })).toBe(false);
    expect(await RawEvent.countDocuments({ _id: { $in: ids }, status: "normalized", leaseOwner: null })).toBe(5);
    expect(ids.map((id) => committed.get(id))).toEqual([1, 1, 1, 1, 1]);
  });

  it("AC-INT-03b: an event failing 10 times becomes dead with an alert; replay after the fix processes it once", async () => {
    const [id] = await rawEvents(1);
    let broken = true;
    let calls = 0;
    const flaky: Processor = async () => {
      calls += 1;
      if (broken) throw new Error("posting rule missing");
      return { status: "normalized" };
    };
    let clock = 0;
    for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
      const s = await runConnectWorker({ owner: "W", now: at(clock), process: flaky });
      expect(s.claimed).toBe(1);
      const ev = (await RawEvent.findById(id).lean())!;
      expect(ev.attempts).toBe(i);
      expect(ev.status).toBe(i < MAX_ATTEMPTS ? "failed" : "dead");
      if (i < MAX_ATTEMPTS) {
        // Not due again before its backoff.
        expect((await runConnectWorker({ owner: "W", now: at(clock + 1), process: flaky })).claimed).toBe(0);
        clock = ev.nextAttemptAt.getTime() - T0.getTime();
      }
    }
    expect(calls).toBe(MAX_ATTEMPTS);
    expect((await runConnectWorker({ owner: "W", now: at(clock + 365 * 86_400_000), process: flaky })).claimed).toBe(0);
    const alerts = await PlatformAlert.find({ tenantId: T, alertType: "connect_event_dead" }).lean();
    expect(alerts).toHaveLength(1);
    expect((alerts[0].metadata as Record<string, unknown>).rawEventId).toBe(id);

    broken = false;
    const { POST } = await import("@/app/api/integrations/raw-events/[id]/replay/route");
    const replay = (tenantId: string) => {
      vi.mocked(auth).mockResolvedValue({ user: { id: "u1", tenantId, role: "admin" } } as never);
      return POST(makeRequest(`http://localhost/api/integrations/raw-events/${id}/replay`, { method: "POST" }), { params: Promise.resolve({ id }) });
    };
    expect((await replay("t-other")).status).toBe(404);
    const res = await replay(T);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ status: "received", attempts: 0 });
    expect((await PlatformAlert.findById(alerts[0]._id).lean<{ resolvedAt?: Date }>())!.resolvedAt).toBeInstanceOf(Date);
    expect(await runConnectWorker({ owner: "W", process: flaky })).toMatchObject({ claimed: 1, done: 1 });
    expect(await runConnectWorker({ owner: "W", process: flaky })).toMatchObject({ claimed: 0 });
    expect(calls).toBe(MAX_ATTEMPTS + 1);
    expect((await RawEvent.findById(id).lean())!.status).toBe("normalized");
    expect((await replay(T)).status).toBe(409);
  });

  it("the default processor normalizes from the stored body, ignores events with no canonical meaning, and defers paused connections", async () => {
    const body = JSON.stringify({ entity: "event", event: "payment.captured", contains: ["payment"], payload: { payment: { entity: { id: "pay_W1", amount: 50000, currency: "INR", status: "captured", created_at: 1765350000 } } }, created_at: 1765350001 });
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    const bodyRef = await bodyStore().put({ tenantId: T, connectionId: String(conn), digest }, body);
    const headers = { "x-razorpay-event-id": "evt_W1" };
    const [captured] = await rawEvents(1, { bodyRef, headers, dedupeKey: "evt:evt_W1", objectId: "pay_W1" });
    const [wrongKey] = await rawEvents(1, { bodyRef, headers, dedupeKey: "evt:not-in-body" });
    await runConnectWorker({ owner: "W", process: normalizeRawEvent });
    // INT-04: a test connection without accounts parks the payment instead of posting it.
    expect((await RawEvent.findById(captured).lean())!.status).toBe("parked");
    expect((await RawEvent.findById(wrongKey).lean())).toMatchObject({ status: "failed", attempts: 1, lastError: expect.stringMatching(/dedupe key/) });

    const c = (await Connection.findById(conn))!;
    c.mode = "paused";
    await c.save();
    const [paused] = await rawEvents(1, { bodyRef, headers, dedupeKey: "evt:evt_W1x" });
    expect(await runConnectWorker({ owner: "W", process: normalizeRawEvent })).toMatchObject({ deferred: 1, done: 0 });
    const p = (await RawEvent.findById(paused).lean())!;
    expect(p).toMatchObject({ status: "received", attempts: 0, leaseOwner: null });
    expect(p.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    c.mode = "test";
    await c.save();
  });
});
