/**
 * INT-11 (PRD §64.9–64.11) Connect screen v2 on a real disposable MongoDB through the routes:
 * AC-INT-11a (Razorpay in test mode in at most 4 screens: catalogue + wizard, one create call with pre-filled
 * accounts) and AC-INT-11b (every health number on screen equals the API). Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
for (const k of ["AZURE_KEY_VAULT_URL", "CONNECT_RAW_BODY_BLOB_SAS_URL"]) delete process.env[k];
vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Connection from "@/models/shared/Connection";
import JournalEntry from "@/models/finance/JournalEntry";
import RawEvent from "@/models/shared/RawEvent";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import ReconRun from "@/models/shared/ReconRun";
import { healthTiles, SETUP_SCREENS, type ConnectionHealth } from "@/components/integrations/connectHealth";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int11";
const USER = new mongoose.Types.ObjectId().toString();
const as = () => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as never);

describe.skipIf(!run)("Connect screen v2 (INT-11)", () => {
  const acc: Record<string, string> = {};
  let connId = "";

  beforeAll(async () => {
    await connectDB();
    await Promise.all([Connection.init(), RawEvent.init(), CanonicalEvent.init(), ReconRun.init()]);
    for (const [k, accountName, accountClass] of [
      ["clearing", "Payment gateway clearing", "other_receivable"],
      ["transit", "Payouts in transit", "other_receivable"],
      ["bank", "HDFC current account", "bank"],
      ["fees", "Bank charges", "other_expense"],
    ] as const) acc[k] = String((await Account.create({ tenantId: T, accountName, accountClass, code: crypto.randomInt(100000, 999999).toString() }))._id);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-11a: catalogue for IN with pre-filled accounts; Razorpay test mode in one create call (≤ 4 screens)", async () => {
    as();
    expect(SETUP_SCREENS).toBeLessThanOrEqual(4);
    const { GET } = await import("@/app/api/integrations/connectors/route");
    const cat = (await (await GET()).json()).data;
    expect(cat.country).toBe("IN");
    const ids = cat.connectors.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["razorpay", "bank_statement"]));
    expect(cat.connectors.find((c: { id: string }) => c.id === "bank_statement").accountSettings).toEqual(["bankAccountId"]);
    expect(cat.suggestions).toMatchObject({ clearingAccountId: acc.clearing, inTransitAccountId: acc.transit, bankAccountId: acc.bank });
    expect(cat.accounts.length).toBe(4);

    // The wizard's single call: credentials, the suggested accounts and the cutover; mode is always test.
    const { POST } = await import("@/app/api/integrations/connections/route");
    const settings = { clearingAccountId: acc.clearing, feeAccountId: acc.fees, inTransitAccountId: acc.transit, bankAccountId: acc.bank, disputeAccountId: null };
    const res = await POST(makeRequest("http://localhost/api/integrations/connections", { method: "POST", body: JSON.stringify({
      connectorId: "razorpay", name: "Razorpay", mode: "live", cutoverAt: "2026-12-01T00:00:00+05:30", settings,
      credentials: { keyId: "rzp_test_X", keySecret: "s", webhookSecret: "w" },
    }) }));
    expect(res.status).toBe(200);
    connId = String((await res.json()).data._id);
    const doc = await Connection.findById(connId).lean();
    expect(doc!.mode).toBe("test");
    expect(doc!.cutoverAt!.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(String(doc!.settings.clearingAccountId)).toBe(acc.clearing);

    // A foreign account id is refused before anything is stored.
    const bad = await POST(makeRequest("http://localhost/api/integrations/connections", { method: "POST", body: JSON.stringify({
      connectorId: "stripe", settings: { bankAccountId: new mongoose.Types.ObjectId().toString() },
    }) }));
    expect(bad.status).toBe(422);
    expect(await Connection.countDocuments({ tenantId: T })).toBe(1);
  });

  it("AC-INT-11b: health numbers come from the server and the screen tiles show exactly those values", async () => {
    as();
    const cid = new mongoose.Types.ObjectId(connId);
    const now = Date.now();
    const raw = (status: string, hoursAgo: number) => ({
      tenantId: T, entityId: T, connectionId: cid, provider: "razorpay", connectorVersion: "1", dedupeKey: crypto.randomUUID(),
      eventType: "payment.captured", origin: "webhook", receivedAt: new Date(now - hoursAgo * 3_600_000), status, attempts: 0,
      nextAttemptAt: new Date(), canonicalIds: [], bodyRef: "x", bodyDigest: "x", headers: {}, signature: { verdict: "valid" },
    });
    await RawEvent.collection.insertMany([raw("posted", 1), raw("posted", 2), raw("parked", 3), raw("dead", 4), raw("posted", 30), raw("dead", 40)]);
    const clearing = new mongoose.Types.ObjectId(acc.clearing);
    await JournalEntry.collection.insertMany([
      { tenantId: T, name: "J1", header: { name: "J1" }, status: "posted", lineIds: [{ accountId: clearing, debit: 1180.1, credit: 0 }, { accountId: new mongoose.Types.ObjectId(acc.bank), debit: 0, credit: 1180.1 }] },
      { tenantId: T, name: "J2", header: { name: "J2" }, status: "posted", lineIds: [{ accountId: clearing, debit: 0, credit: 23.6 }] },
      { tenantId: T, name: "J3", header: { name: "J3" }, status: "draft", lineIds: [{ accountId: clearing, debit: 999, credit: 0 }] },
    ]);
    await ReconRun.collection.insertMany([
      { tenantId: T, connectionId: cid, check: "payout_closure", key: "setl_new", status: "open", runAt: new Date(), createdAt: new Date(now - 3_600_000) },
      { tenantId: T, connectionId: cid, check: "payout_closure", key: "setl_old", status: "fail", runAt: new Date(), createdAt: new Date(now - 86_400_000) },
      { tenantId: T, connectionId: cid, check: "payout_closure", key: "setl_done", status: "pass", runAt: new Date(), createdAt: new Date(now - 9 * 86_400_000) },
    ]);
    const gap = new Date("2026-12-10T06:00:00Z");
    await Connection.updateOne({ _id: cid }, { $set: { lastGapFillAt: gap } });

    const { GET } = await import("@/app/api/integrations/health/route");
    const api: ConnectionHealth[] = (await (await GET()).json()).data;
    const h = api.find((x) => x.connectionId === connId)!;
    expect(h).toMatchObject({
      received24h: 4, posted24h: 2, parked: 1, dead: 2, clearingBalanceMinor: 115650,
      oldestOpenPayout: { key: "setl_old" }, lastGapFillAt: gap.toISOString(), tokenExpiresAt: null,
    });
    const tiles = Object.fromEntries(healthTiles(h).map((t) => [t.key, t.value]));
    expect(tiles).toMatchObject({ received24h: "4", posted24h: "2", parked: "1", dead: "2", clearingBalanceMinor: "1,156.50", lastGapFillAt: "10 Dec 2026", tokenExpiresAt: "--" });
    expect(tiles.oldestOpenPayout).toMatch(/^setl_old · /);
    expect(healthTiles(h)).toHaveLength(8); // every §64.9 monitoring number is a tile
  });

  it("events list carries canonical events and their journals", async () => {
    as();
    const cid = new mongoose.Types.ObjectId(connId);
    const rawId = (await RawEvent.collection.findOne({ connectionId: cid, status: "posted" }))!._id;
    const j = await JournalEntry.collection.findOne({ name: "J1" });
    await CanonicalEvent.collection.insertOne({ tenantId: T, entityId: T, connectionId: cid, rawEventId: rawId, type: "payment.captured", source: { provider: "razorpay", objectType: "payment", objectId: "pay_1", eventId: null }, occurredAt: new Date(), amountMinor: 118010, currency: "INR", payload: {}, state: "posted", journalIds: [j!._id], idempotencyKey: "k1" });
    const { GET } = await import("@/app/api/integrations/raw-events/route");
    const res = await GET(new NextRequest(`http://localhost/api/integrations/raw-events?connectionId=${connId}`));
    const rows = (await res.json()).data;
    expect(rows).toHaveLength(6);
    const hit = rows.find((r: { _id: string }) => r._id === String(rawId));
    expect(hit.canonical[0]).toMatchObject({ type: "payment.captured", state: "posted", amountMinor: 118010, journals: [{ name: "J1", status: "posted" }] });
    expect((await GET(new NextRequest("http://localhost/api/integrations/raw-events?status=bogus"))).status).toBe(400);
  });
});
