/** LOC-02 DB tests: country_pack_rates seeding, stored rows over bundled ones, dated lookup, entity rate API. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import { auth } from "@/auth";
import CountryPackRate from "@/models/finance/CountryPackRate";
import { ensureBuiltInCountryPackRates, getRates, listBuiltInRateTables } from "@/lib/country-packs";
import { GET as getEntityRates } from "@/app/api/v1/entities/[id]/rates/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const tenantId = "loc02rates";
const get = (qs: string) =>
  getEntityRates(new NextRequest(`http://t/api/v1/entities/current/rates?${qs}`), { params: Promise.resolve({ id: "current" }) });

describe.skipIf(!run)("LOC-02 country_pack_rates", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await CountryPackRate.init();
  }, 60_000);

  beforeEach(async () => {
    await CountryPackRate.deleteMany({});
    vi.mocked(auth).mockResolvedValue({ user: { id: "u1", tenantId, role: "finance" } } as never);
  });

  afterAll(async () => {
    await CountryPackRate.deleteMany({});
  });

  it("falls back to the bundled table when nothing is stored", async () => {
    const r = await getRates({ tenantId, table: "gst_rates", asOf: "2026-12-10" });
    expect(r).toMatchObject({ packId: "IN", source: "builtin", tableVersion: 1, asOf: "2026-12-10" });
    expect(r.rows).toHaveLength(27);
  });

  it("seeds idempotently and never overwrites a stored row", async () => {
    const total = listBuiltInRateTables().reduce((n, t) => n + t.rows.length, 0);
    await ensureBuiltInCountryPackRates();
    await CountryPackRate.updateOne({ table: "tds_rates", key: /194C:contractor_individual/ }, { $set: { "value.rate": 99 } });
    await ensureBuiltInCountryPackRates();
    expect(await CountryPackRate.countDocuments()).toBe(total);
    const tds = await getRates({ tenantId, table: "tds_rates", asOf: "2026-12-10" });
    expect(tds.source).toBe("db");
    expect(tds.rows.find((x) => x.key.includes("194C:contractor_individual"))?.value.rate).toBe(99);
  });

  it("reads a stored rate change by transaction date", async () => {
    await ensureBuiltInCountryPackRates();
    const key = "goods:61:2";
    await CountryPackRate.create({ packId: "IN", table: "gst_rates", key, effectiveFrom: "2025-09-22", tableVersion: 2, value: { igst: 18 } });
    const before = await getRates({ tenantId, table: "gst_rates", asOf: "2025-09-21", key });
    const after = await getRates({ tenantId, table: "gst_rates", asOf: "2025-09-22", key });
    expect(before.rows.map((x) => x.value.igst)).toEqual([12]);
    expect(after.rows.map((x) => x.value.igst)).toEqual([18]);
    expect(after.tableVersion).toBe(2);
    await expect(CountryPackRate.create({ packId: "IN", table: "gst_rates", key, effectiveFrom: "2025-09-22", tableVersion: 2, value: {} })).rejects.toThrow(/E11000/);
  });

  it("serves the entity rate API with validation and auth", async () => {
    const ok = await get("table=payroll_statutory&asOf=2026-12-10");
    expect(ok.status).toBe(200);
    expect((await ok.json()).data.rows.find((x: { key: string }) => x.key === "esi.wage_threshold").value.amountMinor).toBe(2100000);
    expect((await get("asOf=2026-12-10")).status).toBe(400);
    expect((await get("table=sales_tax")).status).toBe(404);
    expect((await get("table=gst_rates&asOf=2026-02-30")).status).toBe(422);
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await get("table=gst_rates")).status).toBe(401);
  });
});
