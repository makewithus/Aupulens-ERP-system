/**
 * INT-09 gap fill and shadow mode (D22) on a real disposable MongoDB replica set.
 *  - AC-INT-09a: with webhooks off for an hour, one gap-fill run (every 15 minutes) lists the payments since the sync
 *    cursor, stores them as poll raw events, and the worker posts them; the cursor moves; a re-run stores nothing new;
 *    a paused connection is skipped.
 *  - AC-INT-09b: a shadow connection writes zero journals; the read-only diff reports each proposal against the ledger.
 * Razorpay is never called (fetch mocked). Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: authMock }));

import connectDB from "@/lib/db";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import SyncCursor from "@/models/shared/SyncCursor";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { storeCredentials } from "@/lib/integrations/connectionService";
import { gapFill, runGapFill } from "@/lib/connect/poll";
import { runConnectWorker } from "@/lib/connect/worker";
import { postCanonicalEvents } from "@/lib/connect/postEvents";
import { shadowDiff } from "@/lib/connect/shadowDiff";
import { GET as diffGET } from "@/app/api/integrations/shadow-diff/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int09";
const USER = new mongoose.Types.ObjectId();
let acc: Record<string, mongoose.Types.ObjectId>;
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

async function connection(name: string, mode: "live" | "shadow" | "paused") {
  const c = await Connection.create({
    tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.1.0", externalAccountId: name, name, mode, webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER,
    settings: { clearingAccountId: acc.clearing, feeAccountId: acc.fee, inTransitAccountId: acc.transit, bankAccountId: acc.hdfc },
  });
  await storeCredentials(c, { keyId: `rzp_${name}`, keySecret: "s", webhookSecret: "wh" });
  await c.save();
  return c;
}

describe.skipIf(!run)("INT-09 gap fill and shadow mode", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), Connection.init(), CanonicalEvent.init(), SyncCursor.init(), JournalEntry.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER });
    await applyStartingChart({ tenantId: T, createdBy: String(USER), rows: inStartingChart(["ind-as"]) });
    const mk = async (code: string, name: string, accountClass: string) => (await Account.create({ tenantId: T, code, accountCode: code, name, accountName: name, accountClass, isPosting: true, isActive: true }))._id;
    acc = { clearing: await mk("112901", "Razorpay clearing", "bank"), fee: await mk("619901", "Payment gateway charges", "other_expense"), transit: await mk("112903", "Cash in transit, Razorpay", "bank"), hdfc: await mk("110291", "HDFC current account", "bank") };
    authMock.mockResolvedValue({ user: { tenantId: T, id: String(USER), role: "admin" } });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-09a: payments missed for an hour post after one gap-fill run; the cursor moves; paused is skipped", async () => {
    const live = await connection("live", "live");
    const paused = await connection("paused", "paused");
    const now = new Date();
    const pays = [50, 20].map((minAgo, i) => ({ id: `pay_GF${i}`, entity: "payment", amount: 25_000 * (i + 1), currency: "INR", status: "captured", created_at: sec(new Date(+now - minAgo * 60_000)) }));
    const urls: string[] = [];
    const keys: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      urls.push(String(url));
      keys.push(Buffer.from(String(init?.headers?.Authorization ?? "").replace("Basic ", ""), "base64").toString().split(":")[0]);
      const from = Number(/from=(\d+)/.exec(String(url))?.[1] ?? 0);
      const items = String(url).includes("/payments?") ? pays.filter((p) => p.created_at >= from) : [];
      return new Response(JSON.stringify({ items }), { status: 200 });
    }));

    const summary = await runGapFill(now);
    expect(summary).toMatchObject({ connections: 1, stored: 2, errors: [] });
    expect(new Set(keys)).toEqual(new Set(["rzp_live"])); // the paused connection is never listed
    expect(urls.filter((u) => u.includes("/payments?"))).toHaveLength(1);
    expect(await gapFill(T, String(paused._id), now)).toBeNull();
    expect(await RawEvent.countDocuments({ tenantId: T, origin: "poll" })).toBe(2);
    const cur = await SyncCursor.findOne({ tenantId: T, connectionId: live._id, object: "payments" }).lean();
    expect(+cur!.since!).toBe(+now);
    expect(cur!.lastResult).toMatchObject({ listed: 2, stored: 2, error: null });
    expect(await SyncCursor.countDocuments({ tenantId: T, connectionId: live._id })).toBe(4); // payments, refunds, disputes, settlements

    expect(await runConnectWorker({ owner: "W" })).toMatchObject({ claimed: 2, done: 2 });
    const js = await JournalEntry.find({ tenantId: T, providerObjectId: { $in: ["pay_GF0", "pay_GF1"] }, status: "posted" }).lean();
    expect(js).toHaveLength(2);

    // 15 minutes later: the window starts 5 minutes before the last end; nothing new is stored.
    const later = new Date(+now + 15 * 60_000);
    urls.length = 0;
    const again = await gapFill(T, String(live._id), later);
    expect(again!.reduce((s, r) => s + r.stored, 0)).toBe(0);
    expect(Number(/from=(\d+)/.exec(urls[0])![1])).toBe(sec(new Date(+now - 5 * 60_000)));
  });

  it("a failing list keeps the cursor so the next run retries the same window", async () => {
    const c = await connection("flaky", "live");
    const now = new Date();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const res = await gapFill(T, String(c._id), now);
    expect(res!.every((r) => r.error?.includes("503"))).toBe(true);
    const cur = await SyncCursor.findOne({ tenantId: T, connectionId: c._id, object: "payments" }).lean();
    expect(cur!.since).toBeNull();
    expect(cur!.lastResult!.error).toContain("503");
  });

  it("AC-INT-09b: shadow writes zero journals, and the diff reports missing, then same", async () => {
    const shadow = await connection("shadow", "shadow");
    const conn = { _id: shadow._id, tenantId: T, mode: "shadow" as const, cutoverAt: null, settings: shadow.settings as any };
    const occurredAt = "2026-12-01T06:00:00.000Z";
    const out = await postCanonicalEvents({ rawEventId: new mongoose.Types.ObjectId(), conn, events: [{
      type: "payment.captured", tenantId: T, entityId: T, connectionId: String(shadow._id), source: { provider: "razorpay", objectType: "payment", objectId: "pay_SH1", eventId: null },
      occurredAt, amountMinor: 70_000, currency: "INR", fields: {},
    }] });
    expect(out.status).toBe("parked");
    expect(await JournalEntry.countDocuments({ tenantId: T, providerObjectId: "pay_SH1" })).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: T, rawEventId: { $in: [(await CanonicalEvent.findOne({ tenantId: T, "source.objectId": "pay_SH1" }).lean())!.rawEventId] } })).toBe(0);

    const range = [new Date("2026-12-01T00:00:00Z"), new Date("2026-12-02T00:00:00Z")] as const;
    const first = await shadowDiff(T, String(shadow._id), ...range);
    expect(first.summary).toEqual({ events: 1, same: 0, different: 0, missing: 1 });

    // The books (kept by hand meanwhile) hold the same receipt that day: the proposal agrees.
    const adv = (await findRoleAccount(T, "customer_advance"))!._id;
    await createPostedJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", header: { date: new Date(occurredAt), journalType: "bank", ref: "Razorpay receipt" },
      lineIds: [{ accountId: acc.clearing, label: "r", debit: 700, credit: 0 }, { accountId: adv, label: "r", debit: 0, credit: 700 }] } as any);
    const second = await shadowDiff(T, String(shadow._id), ...range);
    expect(second.summary).toEqual({ events: 1, same: 1, different: 0, missing: 0 });
    expect(second.rows[0]).toMatchObject({ objectId: "pay_SH1", matchedBy: "amount_day", status: "same" });

    const res = await diffGET(new NextRequest(`http://x/api/integrations/shadow-diff?connectionId=${String(shadow._id)}&from=${range[0].toISOString()}&to=${range[1].toISOString()}`));
    expect((await res.json()).data.summary.same).toBe(1);
    expect((await diffGET(new NextRequest("http://x/api/integrations/shadow-diff?connectionId=x"))).status).toBe(400);
  });
});
