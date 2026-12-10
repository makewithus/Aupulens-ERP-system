/**
 * INT-04 (PRD §64.12, D20) on a real disposable MongoDB replica set: AC-INT-04a (payment.captured and a duplicate
 * order.paid for the same payment post one journal), AC-INT-04b (the journal carries rawEventId, providerObjectId
 * and ruleVersion), a lost lease never double-posts, cutover links only, shadow and missing accounts park without
 * ledger writes, and reversal (failed refund; a person's reverse by event id) goes through the posting engine.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import ExternalId from "@/models/shared/ExternalId";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { bodyStore } from "@/lib/connect/bodyStore";
import { claimNext, normalizeRawEvent, runConnectWorker, type LeasedEvent } from "@/lib/connect/worker";
import { LeaseLostError, postCanonicalEvents } from "@/lib/connect/postEvents";
import type { CanonicalEvent as Canonical } from "@/lib/connect/canonical";
import { POST as reversePOST } from "@/app/api/integrations/canonical-events/reverse/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int04";
const USER = new mongoose.Types.ObjectId();
let acc: Record<"clearing" | "fee" | "bank" | "transit" | "dispute", mongoose.Types.ObjectId>;

async function connection(name: string, mode: "test" | "shadow" | "live", extra: { cutoverAt?: Date; noAccounts?: boolean } = {}) {
  const settings = extra.noAccounts ? {} : { clearingAccountId: acc.clearing, feeAccountId: acc.fee, bankAccountId: acc.bank, inTransitAccountId: acc.transit, disputeAccountId: acc.dispute };
  return Connection.create({ tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.0.0", externalAccountId: name, name, mode, settings, cutoverAt: extra.cutoverAt ?? null, webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER });
}

const paymentBody = (event: string, payId: string, contains = ["payment"]) => ({
  entity: "event", event, contains,
  payload: { payment: { entity: { id: payId, entity: "payment", amount: 118000, currency: "INR", status: "captured", fee: 2360, tax: 360, created_at: 1765350000 } }, ...(contains.includes("order") ? { order: { entity: { id: "order_1", entity: "order", status: "paid" } } } : {}) },
  created_at: 1765350005,
});

async function deliver(connId: unknown, body: Record<string, any>, eventId = crypto.randomUUID()) {
  const text = JSON.stringify(body);
  const digest = crypto.createHash("sha256").update(text).digest("hex");
  const bodyRef = await bodyStore().put({ tenantId: T, connectionId: String(connId), digest }, text);
  const doc = await RawEvent.create({
    tenantId: T, entityId: T, connectionId: connId, provider: "razorpay", connectorVersion: "1.0.0", dedupeKey: `evt:${eventId}`, providerEventId: eventId,
    eventType: body.event, objectType: "payment", objectId: body.payload.payment.entity.id, receivedAt: new Date(), signature: { verdict: "valid" },
    headers: { "x-razorpay-event-id": eventId }, bodyRef, bodyDigest: digest, nextAttemptAt: new Date(0),
  });
  return String(doc._id);
}

const journalsFor = (objectId: string) => JournalEntry.find({ tenantId: T, providerObjectId: objectId }).sort({ createdAt: 1 }).lean<any[]>();

function canonical(connId: unknown, type: Canonical["type"], objectId: string, amountMinor: number): Canonical {
  return { type, tenantId: T, entityId: T, connectionId: String(connId), source: { provider: "razorpay", objectType: "refund", objectId, eventId: null }, occurredAt: "2025-12-11T05:00:00.000Z", amountMinor, currency: "INR", fields: {} };
}

describe.skipIf(!run)("Connect posting bridge (INT-04)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), Connection.init(), CanonicalEvent.init(), ExternalId.init(), JournalEntry.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER });
    await applyStartingChart({ tenantId: T, createdBy: String(USER), rows: inStartingChart(["ind-as"]) });
    const mk = async (code: string, name: string, accountClass: string) => (await Account.create({ tenantId: T, code, accountCode: code, name, accountName: name, accountClass, isPosting: true, isActive: true }))._id;
    acc = {
      clearing: await mk("112901", "Razorpay clearing", "bank"),
      fee: await mk("512901", "Payment gateway charges", "other_expense"),
      bank: await mk("112902", "HDFC current", "bank"),
      transit: await mk("112903", "Cash in transit, Razorpay", "bank"),
      dispute: await mk("113901", "Disputed funds receivable", "other_receivable"),
    };
  });
  beforeEach(async () => {
    await RawEvent.deleteMany({ tenantId: T });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-04a/b: payment.captured and a duplicate order.paid for the same payment produce one journal carrying rawEventId, providerObjectId and ruleVersion", async () => {
    const c = await connection("live-a", "live");
    const first = await deliver(c._id, paymentBody("payment.captured", "pay_A1"));
    const dup = await deliver(c._id, paymentBody("order.paid", "pay_A1", ["payment", "order"]));
    expect(await runConnectWorker({ owner: "W" })).toMatchObject({ claimed: 2, done: 2 });
    const js = await journalsFor("pay_A1");
    expect(js).toHaveLength(1);
    expect(String(js[0].rawEventId)).toBe(first);
    expect(js[0]).toMatchObject({ providerObjectId: "pay_A1", ruleVersion: 2, status: "posted", origin: "banking" });
    const dr = js[0].lineIds.find((l: any) => l.debit > 0);
    expect(String(dr.accountId)).toBe(String(acc.clearing));
    expect(dr.debit).toBe(1180);
    const ce = await CanonicalEvent.find({ tenantId: T, "source.objectId": "pay_A1" }).lean();
    expect(ce).toHaveLength(1);
    expect(ce[0]).toMatchObject({ state: "posted", idempotencyKey: "razorpay:pay_A1:payment.captured", ruleVersion: 2 });
    const raws = await RawEvent.find({ _id: { $in: [first, dup] } }).lean();
    expect(raws.map((r) => r.status)).toEqual(["posted", "posted"]);
    expect(raws.every((r) => r.canonicalIds[0] === String(ce[0]._id))).toBe(true);
  });

  it("a worker that lost its lease commits nothing; the new owner posts once and a re-run posts nothing more", async () => {
    const c = await connection("live-b", "live");
    const id = await deliver(c._id, paymentBody("payment.captured", "pay_B1"));
    const leased = (await claimNext("A", new Date(), 60_000)) as LeasedEvent;
    expect(String(leased._id)).toBe(id);
    await RawEvent.updateOne({ _id: id }, { $set: { leaseOwner: "B" } }); // A's lease expired and B took the event
    await expect(normalizeRawEvent(leased, { owner: "A" })).rejects.toBeInstanceOf(LeaseLostError);
    expect(await journalsFor("pay_B1")).toHaveLength(0);
    expect(await CanonicalEvent.countDocuments({ tenantId: T, "source.objectId": "pay_B1" })).toBe(0);
    expect(await normalizeRawEvent(leased, { owner: "B" })).toMatchObject({ status: "posted" });
    expect(await normalizeRawEvent(leased, { owner: "B" })).toMatchObject({ status: "posted" });
    expect(await journalsFor("pay_B1")).toHaveLength(1);
  });

  it("before cutoverAt: linked in external_ids only, never posted", async () => {
    const c = await connection("live-c", "live", { cutoverAt: new Date("2026-01-01T00:00:00Z") });
    const id = await deliver(c._id, paymentBody("payment.captured", "pay_C1"));
    await runConnectWorker({ owner: "W" });
    expect((await RawEvent.findById(id).lean())!.status).toBe("normalized");
    expect(await journalsFor("pay_C1")).toHaveLength(0);
    expect(await CanonicalEvent.countDocuments({ tenantId: T, "source.objectId": "pay_C1" })).toBe(0);
    expect(await ExternalId.findOne({ tenantId: T, connectionId: c._id, externalId: "pay_C1" }).lean()).toMatchObject({ objectType: "payment", model: "pre_cutover", recordId: null });
  });

  it("shadow parks a proposal with no ledger write; missing accounts park, then post after the fix and a replay", async () => {
    const s = await connection("shadow-d", "shadow");
    const sid = await deliver(s._id, paymentBody("payment.captured", "pay_D1"));
    await runConnectWorker({ owner: "W" });
    expect((await RawEvent.findById(sid).lean())!.status).toBe("parked");
    const sce = (await CanonicalEvent.findOne({ tenantId: T, "source.objectId": "pay_D1" }).lean())!;
    expect(sce).toMatchObject({ state: "parked", note: expect.stringMatching(/shadow/), journalIds: [] });
    expect(sce.proposal.map((p) => [p.side, p.accountId !== null, p.amountMinor])).toEqual([["Dr", true, 118000], ["Cr", true, 118000]]);
    expect(await journalsFor("pay_D1")).toHaveLength(0);

    const t = await connection("test-e", "test", { noAccounts: true });
    const tid = await deliver(t._id, paymentBody("payment.captured", "pay_E1"));
    await runConnectWorker({ owner: "W" });
    expect((await RawEvent.findById(tid).lean())!.status).toBe("parked");
    expect((await CanonicalEvent.findOne({ tenantId: T, "source.objectId": "pay_E1" }).lean())!.note).toMatch(/clearingAccountId/);
    expect(await journalsFor("pay_E1")).toHaveLength(0);
    t.settings = { clearingAccountId: acc.clearing, feeAccountId: acc.fee, bankAccountId: acc.bank };
    await t.save();
    await RawEvent.updateOne({ _id: tid }, { $set: { status: "received", nextAttemptAt: new Date(0) } });
    await runConnectWorker({ owner: "W" });
    expect((await RawEvent.findById(tid).lean())!.status).toBe("posted");
    expect(await journalsFor("pay_E1")).toHaveLength(1);
  });

  it("a failed refund reverses its refund through the engine; a reversal that arrives first is retried; a person reverses by event id", async () => {
    const c = await connection("live-f", "live");
    const conn = { _id: c._id, tenantId: T, mode: c.mode, cutoverAt: null, settings: c.settings };
    const raw = () => new mongoose.Types.ObjectId();
    await expect(postCanonicalEvents({ rawEventId: raw(), conn, events: [canonical(c._id, "refund.failed", "rfnd_F1", 18000)] })).rejects.toThrow(/before its refund.created/);
    expect(await postCanonicalEvents({ rawEventId: raw(), conn, events: [canonical(c._id, "refund.created", "rfnd_F1", 18000)] })).toMatchObject({ status: "posted" });
    expect(await postCanonicalEvents({ rawEventId: raw(), conn, events: [canonical(c._id, "refund.failed", "rfnd_F1", 18000)] })).toMatchObject({ status: "posted" });
    const js = await journalsFor("rfnd_F1");
    expect(js).toHaveLength(2);
    expect(js[0]).toMatchObject({ isReversed: true, reversalEntryId: js[1]._id });
    expect(String(js[1].reversedEntryId)).toBe(String(js[0]._id));
    expect((await CanonicalEvent.findOne({ tenantId: T, idempotencyKey: "razorpay:rfnd_F1:refund.created" }).lean())!.state).toBe("reversed");

    // A person reverses the AC-INT-04a payment by event id; replaying its raw event never posts it again.
    const pay = (await CanonicalEvent.findOne({ tenantId: T, idempotencyKey: "razorpay:pay_A1:payment.captured" }).lean())!;
    vi.mocked(auth).mockResolvedValue({ user: { id: String(USER), tenantId: T, role: "admin" } } as never);
    const res = await reversePOST(makeRequest("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [String(pay._id)] }) }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.reversed).toEqual([String(pay._id)]);
    const pj = await journalsFor("pay_A1");
    expect(pj).toHaveLength(2);
    expect(pj[0].isReversed).toBe(true);
    expect(await postCanonicalEvents({ rawEventId: pay.rawEventId, conn, events: [{ ...canonical(c._id, "payment.captured", "pay_A1", 118000), source: { provider: "razorpay", objectType: "payment", objectId: "pay_A1", eventId: null } }] })).toMatchObject({ status: "posted" });
    expect(await journalsFor("pay_A1")).toHaveLength(2);
  });
});
