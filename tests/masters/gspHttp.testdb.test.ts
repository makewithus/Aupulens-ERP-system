/** §61.14 COR-24: the HTTP GSP adapter with `fetch` mocked: nothing leaves the machine. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import GspCallLog from "@/models/sales/GspCallLog";
import GspConfig from "@/models/sales/GspConfig";
import GstinCache from "@/models/sales/GstinCache";
import { cancelIrn, generateEwayBill, generateIrn, lookupGstinCached } from "@/lib/country-packs/gsp";
import { httpGspAdapter } from "@/lib/country-packs/gsp/http";
import { getGspService, isGspAvailable } from "@/lib/einvoice/gspService";

const T = "t-cor24-http";
const GSTIN = "27AAPFU0939F1ZV";
const IRN = "c".repeat(64);
const payload = { docId: "d1", invoiceNumber: "INV/1", invoiceDate: "2026-12-10", sellerGstin: GSTIN, totalAmountMinor: 118000, taxAmountMinor: 18000 };
const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const sent = () => { const [url, init] = fetchMock.mock.lastCall as [string, any]; return { url, ...init, json: init.body ? JSON.parse(init.body) : null }; };
const platform = () => { vi.stubEnv("GSP_API_URL", "https://gsp.test/v1/"); vi.stubEnv("GSP_API_KEY", "platform-key"); };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  for (const key of ["GSP_API_URL", "GSP_API_KEY", "GSP_GSTIN", "GST_API_KEY"]) vi.stubEnv(key, "");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("HTTP GSP adapter (COR-24)", () => {
  const ctx = (credentials: object) => ({ tenantId: T, provider: "acme", mode: "live" as const, credentials });

  it("needs an https URL, and gives the platform key to the platform's GSP only", async () => {
    for (const endpointUrl of ["", "ftp://x", "http://gsp.test", "https://u:p@gsp.test", "https://gsp.test?a=1", "nonsense"]) {
      await expect(httpGspAdapter.generateIrn(ctx({ endpointUrl }), payload)).rejects.toThrow(/URL/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    platform();
    answer({ irn: IRN });
    await httpGspAdapter.generateIrn(ctx({ endpointUrl: "https://own.test/", password: "own-secret" }), payload);
    expect(sent().url).toBe("https://own.test/irn");
    expect(JSON.stringify(sent().headers)).not.toContain("platform-key");
    expect(sent()).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer own-secret" } });
    answer({ irn: IRN });
    await httpGspAdapter.generateIrn(ctx({}), payload);
    expect(sent()).toMatchObject({ url: "https://gsp.test/v1/irn", headers: { "x-api-key": "platform-key" } });
  });

  it("accepts only an answer that carries a real number, and makes none up", async () => {
    platform();
    for (const body of [{}, "", { irn: "" }, { irn: "STUB-1" }, { ok: false, irn: IRN }, { error: { message: "Duplicate IRN" }, irn: IRN }, "<html>"]) {
      answer(body);
      await expect(httpGspAdapter.generateIrn(ctx({}), payload)).rejects.toThrow();
    }
    answer({ error: "Invalid HSN" }, 400);
    await expect(httpGspAdapter.generateIrn(ctx({}), payload)).rejects.toThrow("Invalid HSN");
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED secret-host"));
    await expect(httpGspAdapter.generateIrn(ctx({}), payload)).rejects.toThrow("The GSP did not answer.");
    answer({ irn: IRN });
    expect(await httpGspAdapter.generateIrn(ctx({}), payload)).toEqual({ irn: IRN, ackNo: "", ackDate: "", signedQrCode: "" });
    answer({});
    await expect(httpGspAdapter.cancelIrn(ctx({}), { docId: "d1", irn: IRN, reasonCode: "1" })).rejects.toThrow(/did not confirm/);
    await expect(httpGspAdapter.generateIrn(ctx({ gstin: "29AAPFU0939F1ZR" }), payload)).rejects.toThrow(/seller GSTIN/);
  });

  it("the e-invoice screen's service is off without the env, and sends the invoice's own facts with it", async () => {
    expect(isGspAvailable()).toBe(false);
    vi.stubEnv("GSP_API_URL", "https://gsp.test");
    expect(isGspAvailable()).toBe(false);
    platform();
    expect(isGspAvailable()).toBe(true);
    const creds = { provider: "acme", username: "u", password: "p" };
    const input = { docId: "d1", invoiceNumber: "INV/1", invoiceDate: "2026-12-10", sellerGstin: GSTIN, totalAmount: 1180, taxAmount: 180 };
    expect((await getGspService().generateEinvoice(creds, { ...input, sellerGstin: undefined })).ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    answer({ irn: IRN, ackNo: "1", ackDate: "2026-12-10T10:00:00Z" });
    expect(await getGspService().generateEinvoice(creds, input)).toMatchObject({ ok: true, irn: IRN });
    expect(sent().json).toEqual(payload);
    answer({ ok: false, error: "Bad password" });
    expect(await getGspService().validateCredentials(creds)).toEqual({ ok: false, error: "Bad password" });
  });
});

describe.skipIf(process.env.QA_RUN_DB_TESTS !== "1")("which GSP a company gets (COR-24)", () => {
  beforeAll(async () => { await connectDB(); expect(mongoose.connection.name).toMatch(/^aupulens_test_/); }, 60_000);
  beforeEach(async () => { await Promise.all([GspConfig.deleteMany({}), GspCallLog.deleteMany({}), GstinCache.deleteMany({})]); });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("unset: refuses. Set: live answers, one call per document, and a disabled config stays off", async () => {
    await expect(generateIrn(T, payload)).rejects.toMatchObject({ code: "GSP_NOT_CONNECTED" });
    platform();
    vi.stubEnv("GSP_PROVIDER", "sandbox"); // must not turn the made-up numbers into live ones
    answer({ error: "Portal down" }, 503);
    await expect(generateIrn(T, payload)).rejects.toThrow("Portal down");
    answer({ irn: IRN, ackNo: "1", ackDate: "2026-12-10" });
    expect(await generateIrn(T, payload)).toMatchObject({ test: false, replayed: false, result: { irn: IRN } });
    expect(await generateIrn(T, payload)).toMatchObject({ test: false, replayed: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answer({ ewbNo: "12" });
    await expect(generateEwayBill(T, { docId: "d1", invoiceNumber: "INV/1", fromPincode: "1", toPincode: "2", distanceKm: 1, transportMode: "road" })).rejects.toThrow(/no valid e-way/);

    await GspConfig.create({ tenantId: T, provider: "sandbox", mode: "sandbox", enabled: false });
    await expect(cancelIrn(T, { docId: "d1", irn: IRN, reasonCode: "1" })).rejects.toMatchObject({ code: "GSP_NOT_CONNECTED" });
  });

  it("uses the company's own endpoint and secret, and refuses a named provider with no URL", async () => {
    await GspConfig.create({ tenantId: T, provider: "http", mode: "live" });
    await expect(generateIrn(T, payload)).rejects.toMatchObject({ code: "GSP_NOT_CONNECTED" });
    await GspConfig.updateOne({ tenantId: T }, { $set: { provider: "acme", endpointUrl: "https://own.test", encryptedSecret: encrypt("own-secret"), gstin: GSTIN } });
    answer({ irn: IRN });
    expect((await generateIrn(T, payload)).test).toBe(false);
    expect(sent().headers).toMatchObject({ Authorization: "Bearer own-secret", "x-gstin": GSTIN });
  });

  it("GSTIN lookup: a live answer is cached; a failing GSP falls back to the offline check, unverified", async () => {
    platform();
    answer({ error: "down" }, 500);
    expect(await lookupGstinCached(T, GSTIN)).toMatchObject({ live: false, profile: { legalName: "", status: "unverified" } });
    answer({ gstin: GSTIN, legalName: "Real Co", status: "Cancelled suo-moto" });
    expect(await lookupGstinCached(T, GSTIN)).toMatchObject({ live: true, cached: false, profile: { legalName: "Real Co", status: "cancelled" } });
    expect(await lookupGstinCached(T, GSTIN)).toMatchObject({ live: true, cached: true });
  });
});
