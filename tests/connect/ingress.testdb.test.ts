/**
 * INT-02 (PRD §64.12) on a real disposable MongoDB through the public route: AC-INT-02a (50 deliveries → 1 raw
 * event), AC-INT-02b (bad signature → 401, nothing stored), AC-INT-02c (database outage → non-2xx so the provider
 * retries). Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;

import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import RawEvent from "@/models/shared/RawEvent";
import RawEventBody from "@/models/shared/RawEventBody";
import { newWebhookToken, storeCredentials } from "@/lib/integrations/connectionService";
import { signForScheme } from "@/lib/integrations/webhookVerify";
import { bodyStore } from "@/lib/connect/bodyStore";
import Party from "@/models/shared/Party";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int02";
const SECRET = "whsec_int02_fixture";
type Route = typeof import("@/app/api/public/connect/webhooks/[connectionId]/[token]/route");
let route: Route;
let oldRoute: typeof import("@/app/api/public/integrations/webhooks/[connectionId]/[token]/route");

async function connection(connectorId: "razorpay" | "stripe" | "generic_webhook" | "gmail", secretField: string) {
  const token = newWebhookToken();
  const job = new Connection({ tenantId: T, entityId: T, connectorId, connectorVersion: "1.0.0", externalAccountId: token, name: connectorId, webhookToken: token, createdBy: new mongoose.Types.ObjectId() });
  await storeCredentials(job, { [secretField]: SECRET });
  await job.save();
  return { id: String(job._id), token };
}

const send = (r: Pick<Route, "POST">, c: { id: string; token: string }, body: string, headers: Record<string, string>) =>
  r.POST(new NextRequest(`http://localhost/api/public/connect/webhooks/${c.id}/${c.token}`, { method: "POST", body, headers }), { params: Promise.resolve({ connectionId: c.id, token: c.token }) });

const razorpayBody = JSON.stringify({ entity: "event", event: "payment.captured", contains: ["payment"], payload: { payment: { entity: { id: "pay_INT02", amount: 118000, currency: "INR", status: "captured", created_at: 1765350000 } } }, created_at: 1765350005 });

describe.skipIf(!run)("ingress v2 (INT-02)", () => {
  let rzp: { id: string; token: string };

  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), RawEventBody.init(), Connection.init()]);
    route = await import("@/app/api/public/connect/webhooks/[connectionId]/[token]/route");
    oldRoute = await import("@/app/api/public/integrations/webhooks/[connectionId]/[token]/route");
    rzp = await connection("razorpay", "webhookSecret");
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-02a: the same signed delivery sent 50 times creates one raw event and one stored body", async () => {
    const headers = { "x-razorpay-signature": signForScheme("hmac_sha256_hex", razorpayBody, SECRET), "x-razorpay-event-id": "evt_INT02_1", "content-type": "application/json" };
    const statuses = await Promise.all(Array.from({ length: 50 }, () => send(route, rzp, razorpayBody, headers).then((r) => r.status)));
    expect(statuses.every((s) => s === 200)).toBe(true);
    const rows = await RawEvent.find({ tenantId: T, providerEventId: "evt_INT02_1" }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "razorpay", connectorVersion: "1.1.0", dedupeKey: "evt:evt_INT02_1", eventType: "payment.captured", objectType: "payment", objectId: "pay_INT02", status: "received", attempts: 0 });
    expect(rows[0].headers).toEqual({ "content-type": "application/json", "x-razorpay-event-id": "evt_INT02_1" });
    expect(await RawEventBody.countDocuments({ tenantId: T })).toBe(1);
    const stored = await RawEventBody.findOne({ tenantId: T }).lean();
    expect(stored!.cipher).not.toContain("pay_INT02");
    expect(await bodyStore().get(T, rows[0].bodyRef)).toBe(razorpayBody);
    await expect(bodyStore().get("another-tenant", rows[0].bodyRef)).rejects.toThrow();
    // The pre-v2 URL runs the same ingress.
    expect((await send(oldRoute, rzp, razorpayBody, headers)).status).toBe(200);
    expect(await RawEvent.countDocuments({ tenantId: T })).toBe(1);
  }, 60_000);

  it("AC-INT-02b: a bad signature stores nothing and returns 401", async () => {
    const before = [await RawEvent.countDocuments(), await RawEventBody.countDocuments()];
    const body = razorpayBody.replace("pay_INT02", "pay_FORGED");
    const res = await send(route, rzp, body, { "x-razorpay-signature": signForScheme("hmac_sha256_hex", body, "wrong-secret"), "x-razorpay-event-id": "evt_FORGED" });
    expect(res.status).toBe(401);
    expect((await send(route, rzp, body, {})).status).toBe(401);
    expect([await RawEvent.countDocuments(), await RawEventBody.countDocuments()]).toEqual(before);
    expect((await send(route, { id: rzp.id, token: "0".repeat(48) }, razorpayBody, {})).status).toBe(404);
    expect((await send(route, { id: "not-an-id", token: rzp.token }, razorpayBody, {})).status).toBe(404);
  });

  it("AC-INT-02c: a database outage answers 503 so the provider retries, and the retry stores the event", async () => {
    const body = razorpayBody.replace("pay_INT02", "pay_OUTAGE");
    const headers = { "x-razorpay-signature": signForScheme("hmac_sha256_hex", body, SECRET), "x-razorpay-event-id": "evt_OUTAGE" };
    const down = new mongoose.mongo.MongoServerSelectionError("connection refused (forced outage)", { type: "Unknown", servers: new Map() } as never);
    const spy = vi.spyOn(RawEvent, "insertMany").mockRejectedValueOnce(down);
    const res = await send(route, rzp, body, headers);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
    const lookup = vi.spyOn(Connection, "findOne").mockImplementationOnce(() => { throw down; });
    expect((await send(route, rzp, body, headers)).status).toBe(503);
    spy.mockRestore();
    lookup.mockRestore();
    expect(await RawEvent.countDocuments({ tenantId: T, providerEventId: "evt_OUTAGE" })).toBe(0);
    expect((await send(route, rzp, body, headers)).status).toBe(200);
    expect(await RawEvent.countDocuments({ tenantId: T, providerEventId: "evt_OUTAGE" })).toBe(1);
  });

  it("Stripe: a header with two v1 values during secret rotation is accepted (I-04)", async () => {
    const st = await connection("stripe", "webhookSecret");
    const body = JSON.stringify({ id: "evt_STRIPE_ROT", type: "charge.succeeded", created: 1765350200, data: { object: { id: "ch_ROT", object: "charge", amount: 2500, currency: "usd", status: "succeeded" } } });
    const t = Math.floor(Date.now() / 1000);
    const mine = signForScheme("stripe", body, SECRET, t).split(",v1=")[1];
    const res = await send(route, st, body, { "stripe-signature": `t=${t},v1=${crypto.randomBytes(32).toString("hex")},v1=${mine}` });
    expect(res.status).toBe(200);
    expect(await RawEvent.findOne({ tenantId: T, providerEventId: "evt_STRIPE_ROT" }).lean()).toMatchObject({ dedupeKey: "evt:evt_STRIPE_ROT", objectId: "ch_ROT" });
  });

  it("keeps a verified body it cannot parse (status failed) and never edits a raw event outside its status fields", async () => {
    const gw = await connection("generic_webhook", "signingSecret");
    const body = "not json";
    expect((await send(route, gw, body, { "x-aupulens-signature": signForScheme("hmac_sha256_hex", body, SECRET) })).status).toBe(200);
    const row = await RawEvent.findOne({ tenantId: T, eventType: "unparsed" });
    expect(row).toMatchObject({ status: "failed", objectId: null });
    expect(row!.lastError).toMatch(/Unreadable body/);
    await expect(RawEvent.updateOne({ _id: row!._id }, { $set: { bodyRef: "x" } })).rejects.toThrow(/RAW_EVENT_IMMUTABLE/);
    await expect(RawEvent.updateOne({ _id: row!._id }, { $set: { status: "ignored" }, $inc: { attempts: 1 } })).resolves.toBeTruthy();
    row!.dedupeKey = "changed";
    await expect(row!.save()).rejects.toThrow(/RAW_EVENT_IMMUTABLE/);
  });

  it("a paused connection (kill switch) keeps receiving and storing events", async () => {
    const conn = (await Connection.findById(rzp.id))!;
    conn.mode = "paused";
    await conn.save();
    const body = razorpayBody.replace("pay_INT02", "pay_PAUSED");
    const res = await send(route, rzp, body, { "x-razorpay-signature": signForScheme("hmac_sha256_hex", body, SECRET), "x-razorpay-event-id": "evt_PAUSED" });
    expect(res.status).toBe(200);
    expect(await RawEvent.countDocuments({ tenantId: T, providerEventId: "evt_PAUSED", status: "received" })).toBe(1);
    conn.mode = "test";
    await conn.save();
  });

  it("F39 #4 (AC-XINT-02b): personal mail is acknowledged with zero writes; only server-known parties pass", async () => {
    const gm = await connection("gmail", "pubsubSecret");
    const signed = (b: string) => ({ "x-aupulens-gmail-signature": signForScheme("hmac_sha256_hex", b, SECRET) });
    const before = { rows: await RawEvent.countDocuments({ tenantId: T }), bodies: await RawEventBody.countDocuments({}) };
    // The payload vouches for itself (knownAddresses, matchedPartyId): ignored, nothing stored.
    const personal = JSON.stringify({ id: "g_pers", from: "friend@gmail.com", to: "me@co.in", subject: "Dinner", matchedPartyId: "p1", knownAddresses: ["friend@gmail.com"] });
    const res = await send(route, gm, personal, signed(personal));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, stored: 0, ignored: true });
    expect(await RawEvent.countDocuments({ tenantId: T })).toBe(before.rows);
    expect(await RawEventBody.countDocuments({})).toBe(before.bodies);
    // HR mail from a known party is still blocked.
    await Party.create({ tenantId: T, legalName: "Acme Traders", displayName: "Acme Traders", nameNorm: "acme traders", emailPrimary: "procurement@acmetraders.in" });
    const hr = JSON.stringify({ id: "g_hr", from: "procurement@acmetraders.in", to: "me@co.in", subject: "Your payslip" });
    expect(await (await send(route, gm, hr, signed(hr))).json()).toMatchObject({ stored: 0, ignored: true });
    // A tenant party's address (resolved by the server) passes.
    const party = JSON.stringify({ id: "g_party", from: "procurement@acmetraders.in", to: "me@co.in", subject: "PO 44" });
    expect(await (await send(route, gm, party, signed(party))).json()).toMatchObject({ stored: 1 });
  });
});
