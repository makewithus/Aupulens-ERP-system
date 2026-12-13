/**
 * QA-06 (FTG pp. 6-7, CM03 p. 32 REL-06; D43): Application Insights emitter and the hourly books-health monitor
 * (INV-1..3, INV-5, outbox SLA / DLQ, audit-chain tail) raising critical finance attention items.
 * "An injected imbalance on a test tenant pages within 60 minutes": the monitor job runs every 60 minutes.
 * Real disposable MongoDB for the DB block; skipped unless QA_RUN_DB_TESTS=1. No network: fetch is stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AiEvent from "@/models/ai/AiEvent";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { appendAudit } from "@/lib/audit/chain";
import { buildEnvelope, parseConnectionString, trackEvent } from "@/lib/platform/telemetry";
import { runBooksHealthMonitor } from "@/lib/platform/monitoring";
import { getJobDefinition } from "@/lib/platform/scheduler/registry";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-qa06";
const CS = "InstrumentationKey=11111111-2222-3333-4444-555555555555;IngestionEndpoint=https://centralindia-0.in.applicationinsights.azure.com/;LiveEndpoint=https://x";

describe("QA-06 telemetry emitter (pure)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  });

  it("parses the connection string and builds a v2 envelope", () => {
    expect(parseConnectionString(CS)).toEqual({ iKey: "11111111-2222-3333-4444-555555555555", endpoint: "https://centralindia-0.in.applicationinsights.azure.com" });
    expect(parseConnectionString("LiveEndpoint=x")).toBeNull();
    expect(parseConnectionString(undefined)).toBeNull();
    const env = buildEnvelope("ab-cd", "Event", { name: "X" }, new Date("2026-12-13T00:00:00Z"));
    expect(env).toMatchObject({ name: "Microsoft.ApplicationInsights.abcd.Event", iKey: "ab-cd", time: "2026-12-13T00:00:00.000Z", data: { baseType: "EventData", baseData: { ver: 2, name: "X" } } });
  });

  it("posts to <IngestionEndpoint>/v2/track when configured, is a no-op without it, and never throws", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await trackEvent("Nothing");
    expect(fetchMock).not.toHaveBeenCalled();
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = CS;
    await trackEvent("BooksHealthCheck", { tenantId: "t", ok: false }, { stuck: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://centralindia-0.in.applicationinsights.azure.com/v2/track");
    expect(JSON.parse(init.body)[0].data.baseData).toMatchObject({ name: "BooksHealthCheck", properties: { tenantId: "t", ok: "false" }, measurements: { stuck: 2 } });
    fetchMock.mockRejectedValueOnce(new Error("down"));
    await expect(trackEvent("X")).resolves.toBeUndefined();
  });

  it("schedules the monitor at most hourly", () => {
    expect(getJobDefinition("books-health-monitor")!.intervalMinutes).toBeLessThanOrEqual(60);
  });
});

describe.skipIf(!runDb)("QA-06 books-health monitor (DB)", () => {
  let cash: string;
  const item = (check: string) => AiAttentionItem.findOne({ tenantId: T, dedupeKey: `books-health-monitor:${check}` }).lean<any>();

  beforeAll(async () => {
    await connectDB();
    await Promise.all([JournalEntry.init(), AiEvent.init(), AiAttentionItem.init(), DocumentAudit.init()]);
    cash = String((await Account.create({ tenantId: T, accountName: "Main Cash", accountClass: "cash" }))._id);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("a healthy tenant raises nothing", async () => {
    const s = await runBooksHealthMonitor({ tenantIds: [T] });
    expect(s).toMatchObject({ tenantsChecked: 1, unhealthy: [], alertsOpen: 0, errors: [] });
    expect(await AiAttentionItem.countDocuments({ tenantId: T })).toBe(0);
  });

  it("an injected imbalance, a dead letter, an old undelivered event and a tampered audit row each raise one critical alert; fixing them resolves it", async () => {
    // Written past the posting engine on purpose, as a bug or a direct DB write would.
    const bad = await JournalEntry.collection.insertOne({ tenantId: T, status: "posted", voucherStatus: "posted", header: { name: "BAD/1", date: new Date("2026-12-01") }, lineIds: [{ accountId: cash, debit: 100, credit: 0 }] });
    const dead = await AiEvent.create({ tenantId: T, stream: "business", eventKey: "sales.invoice.posted", status: "dead_letter", payload: {}, dedupeKey: "qa06:dead" });
    const old = await AiEvent.collection.insertOne({ tenantId: T, stream: "business", eventKey: "sales.invoice.posted", status: "failed", payload: {}, dedupeKey: "qa06:old", createdAt: new Date(Date.now() - 2 * 3600_000) });
    const row = await appendAudit({ tenantId: T, objectType: "test", objectId: new mongoose.Types.ObjectId(), action: "a" });
    await DocumentAudit.collection.updateOne({ _id: row._id }, { $set: { action: "b" } });

    const s = await runBooksHealthMonitor({ tenantIds: [T] });
    expect(s.unhealthy).toEqual([T]);
    expect(await item("invariants")).toMatchObject({ severity: "critical", priority: "critical", status: "open", module: "finance", kind: "exception" });
    expect((await item("invariants")).why).toMatch(/INV-1/);
    expect((await item("outbox")).why).toBe("1 business event(s) undelivered after 1 hour, 1 dead-lettered");
    expect((await item("audit_chain")).why).toMatch(/row 1: row content does not match its hash/);
    expect(await item("inv5")).toBeNull();

    await runBooksHealthMonitor({ tenantIds: [T] }); // deduped: still one item per check
    expect(await AiAttentionItem.countDocuments({ tenantId: T })).toBe(3);

    await JournalEntry.collection.deleteOne({ _id: bad.insertedId });
    await AiEvent.collection.deleteMany({ _id: { $in: [dead._id, old.insertedId] } });
    await DocumentAudit.collection.updateOne({ _id: row._id }, { $set: { action: "a" } });
    expect(await runBooksHealthMonitor({ tenantIds: [T] })).toMatchObject({ unhealthy: [], alertsOpen: 0 });
    for (const c of ["invariants", "outbox", "audit_chain"]) expect((await item(c)).status).toBe("auto_resolved");
  });
});
