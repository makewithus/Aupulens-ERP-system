/**
 * PLT-02 (CM03 pp. 5, 33): India country-pack GSP adapter interface, sandbox mock,
 * 24-hour GSTIN lookup cache, per-document idempotency logs, and /api/v2/masters/gstin/[gstin].
 * Skipped unless QA_RUN_DB_TESTS=1 for DB-backed cache/log checks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import GspConfig from "@/models/sales/GspConfig";
import GstinCache from "@/models/sales/GstinCache";
import GspCallLog from "@/models/sales/GspCallLog";
import {
  GSTIN_CACHE_TTL_MS,
  cancelIrn,
  generateEwayBill,
  generateIrn,
  lookupGstinCached,
  registerGspAdapter,
  setGspAdapterOverride,
  type GspAdapter,
} from "@/lib/country-packs/gsp";
import { sandboxGspAdapter } from "@/lib/country-packs/gsp/sandbox";

const TENANT = "t-plt02-gsp";
const VALID_GSTIN = "27AAPFU0939F1ZV";

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: new mongoose.Types.ObjectId().toString(), tenantId: TENANT, role: "admin", name: "GSP Tester" } })),
}));

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!runDb)("GSP Adapter & 24h GSTIN Cache (PLT-02)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([GspConfig.init(), GstinCache.init(), GspCallLog.init()]);
  });

  beforeEach(async () => {
    setGspAdapterOverride(null);
    vi.restoreAllMocks();
    await Promise.all([
      GspConfig.deleteMany({}),
      GstinCache.deleteMany({}),
      GspCallLog.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    setGspAdapterOverride(null);
    await mongoose.connection.dropDatabase();
  });

  it("caches GSTIN lookups for 24 hours, skips upstream adapter within TTL, and refreshes after 24h", async () => {
    let upstreamCalls = 0;
    const spyAdapter: GspAdapter = {
      id: "spy-sandbox",
      async lookupGstin(ctx, gstin) {
        upstreamCalls += 1;
        return sandboxGspAdapter.lookupGstin(ctx, gstin);
      },
      generateIrn: sandboxGspAdapter.generateIrn.bind(sandboxGspAdapter),
      cancelIrn: sandboxGspAdapter.cancelIrn.bind(sandboxGspAdapter),
      generateEwayBill: sandboxGspAdapter.generateEwayBill.bind(sandboxGspAdapter),
      cancelEwayBill: sandboxGspAdapter.cancelEwayBill.bind(sandboxGspAdapter),
    };

    const t0 = new Date("2026-12-11T10:00:00Z");
    const first = await lookupGstinCached(TENANT, VALID_GSTIN, { now: t0, adapter: spyAdapter });
    expect(first.cached).toBe(false);
    expect(first.profile.gstin).toBe(VALID_GSTIN);
    expect(first.profile.stateCode).toBe("27");
    expect(first.profile.pan).toBe("AAPFU0939F");
    expect(upstreamCalls).toBe(1);

    // 1 hour later: served purely from 24h cache
    const t1h = new Date(t0.getTime() + 60 * 60 * 1000);
    const second = await lookupGstinCached(TENANT, VALID_GSTIN, { now: t1h, adapter: spyAdapter });
    expect(second.cached).toBe(true);
    expect(second.profile.legalName).toBe(first.profile.legalName);
    expect(upstreamCalls).toBe(1);

    // 24h + 1ms later: cache expired -> calls adapter again cleanly
    const tExpired = new Date(t0.getTime() + GSTIN_CACHE_TTL_MS + 1);
    const third = await lookupGstinCached(TENANT, VALID_GSTIN, { now: tExpired, adapter: spyAdapter });
    expect(third.cached).toBe(false);
    expect(upstreamCalls).toBe(2);
  });

  it("is idempotent per document ID for IRN / EWB operations and logs every request/response", async () => {
    let irnCalls = 0;
    const spyAdapter: GspAdapter = {
      id: "spy-irn",
      lookupGstin: sandboxGspAdapter.lookupGstin.bind(sandboxGspAdapter),
      async generateIrn(ctx, payload) {
        irnCalls += 1;
        return sandboxGspAdapter.generateIrn(ctx, payload);
      },
      cancelIrn: sandboxGspAdapter.cancelIrn.bind(sandboxGspAdapter),
      generateEwayBill: sandboxGspAdapter.generateEwayBill.bind(sandboxGspAdapter),
      cancelEwayBill: sandboxGspAdapter.cancelEwayBill.bind(sandboxGspAdapter),
    };

    const invPayload = {
      docId: "inv-doc-001",
      invoiceNumber: "INV/2026/001",
      invoiceDate: "2026-12-11",
      sellerGstin: VALID_GSTIN,
      totalAmountMinor: 118000,
      taxAmountMinor: 18000,
    };

    const r1 = await generateIrn(TENANT, invPayload, spyAdapter);
    const r2 = await generateIrn(TENANT, invPayload, spyAdapter);
    expect(r1.replayed).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.result.irn).toBe(r1.result.irn);
    expect(irnCalls).toBe(1);

    const cancelRes = await cancelIrn(
      TENANT,
      { docId: "inv-doc-001", irn: r1.result.irn, reasonCode: "1", remarks: "Duplicate" },
      spyAdapter,
    );
    expect(cancelRes.replayed).toBe(false);
    expect(cancelRes.result.irn).toBe(r1.result.irn);

    const ewbRes = await generateEwayBill(
      TENANT,
      {
        docId: "inv-doc-001",
        irn: r1.result.irn,
        invoiceNumber: "INV/2026/001",
        fromPincode: "400001",
        toPincode: "560001",
        distanceKm: 980,
        transportMode: "road",
      },
      spyAdapter,
    );
    expect(ewbRes.result.ewbNo).toHaveLength(12);

    const logs = await GspCallLog.find({ tenantId: TENANT }).lean();
    expect(logs.map((l) => l.operation).sort()).toEqual(["cancelIrn", "generateEwayBill", "generateIrn"]);
  });

  it("COR-24: refuses without a set-up GSP, keeps sandbox answers apart from live ones, and needs an IRN in the answer", async () => {
    const payload = { docId: "inv-cor24", invoiceNumber: "INV/24", invoiceDate: "2026-12-11", sellerGstin: VALID_GSTIN, totalAmountMinor: 100, taxAmountMinor: 0 };
    const refused = { code: "GSP_NOT_CONNECTED", status: 422 };
    await expect(generateIrn(TENANT, payload)).rejects.toMatchObject(refused);
    const config = (over: object) => GspConfig.findOneAndUpdate({ tenantId: TENANT }, { $set: { tenantId: TENANT, enabled: true, ...over } }, { upsert: true });
    for (const over of [{ provider: "not-built", mode: "live" }, { provider: "sandbox", mode: "live" }, { provider: "sandbox", mode: "sandbox", enabled: false }]) {
      await config(over);
      await expect(generateIrn(TENANT, payload)).rejects.toMatchObject(refused);
    }
    expect(await GspCallLog.countDocuments({ tenantId: TENANT })).toBe(0);

    await config({ provider: "sandbox", mode: "sandbox" });
    expect((await generateIrn(TENANT, payload)).test).toBe(true);
    let irn = "";
    registerGspAdapter(Object.assign(Object.create(sandboxGspAdapter), { id: "acme", generateIrn: async () => ({ irn, ackNo: "1", ackDate: "2026-12-11" }) }));
    await config({ provider: "acme", mode: "live" });
    await expect(generateIrn(TENANT, payload)).rejects.toThrow(/no IRN/);
    irn = "b".repeat(64);
    expect(await generateIrn(TENANT, payload)).toMatchObject({ test: false, replayed: false, result: { irn } });
    expect(await generateIrn(TENANT, payload)).toMatchObject({ test: false, replayed: true });
  });

  it("exposes GET /api/v2/masters/gstin/[gstin] with 422 checksum rejection and 24h cached hits", async () => {
    const gstinRoute = await import("@/app/api/v2/masters/gstin/[gstin]/route");

    const bad = await gstinRoute.GET(
      new NextRequest("http://localhost/api/v2/masters/gstin/27AAPFU0939F1ZZ"),
      { params: Promise.resolve({ gstin: "27AAPFU0939F1ZZ" }) },
    );
    expect(bad.status).toBe(422);
    expect((await bad.json()).code).toBe("GSTIN_INVALID");

    const miss = await gstinRoute.GET(
      new NextRequest(`http://localhost/api/v2/masters/gstin/${VALID_GSTIN}`),
      { params: Promise.resolve({ gstin: VALID_GSTIN }) },
    );
    expect(miss.status).toBe(200);
    const unconfiguredJson = await miss.json();
    expect(unconfiguredJson.cached).toBe(false);
    expect(unconfiguredJson.live).toBe(false);
    expect(unconfiguredJson.profile.legalName).toBe("");

    // Explicit sandbox opt-in caches sandbox lookups for 24h (matching COR-24).
    await GspConfig.create({ tenantId: TENANT, provider: "sandbox", mode: "sandbox", enabled: true });
    const sandboxMiss = await gstinRoute.GET(
      new NextRequest(`http://localhost/api/v2/masters/gstin/${VALID_GSTIN}`),
      { params: Promise.resolve({ gstin: VALID_GSTIN }) },
    );
    expect(sandboxMiss.status).toBe(200);
    expect((await sandboxMiss.json()).cached).toBe(false);

    const hit = await gstinRoute.GET(
      new NextRequest(`http://localhost/api/v2/masters/gstin/${VALID_GSTIN}`),
      { params: Promise.resolve({ gstin: VALID_GSTIN }) },
    );
    expect(hit.status).toBe(200);
    expect((await hit.json()).cached).toBe(true);
  });
});

