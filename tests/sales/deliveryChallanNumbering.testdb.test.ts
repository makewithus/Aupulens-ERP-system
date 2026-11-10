/**
 * C-32: delivery-challan numbers are assigned by the server when the user leaves the number blank (the client used
 * to send DC-<year>-<random 0-999>, which collided often). Atomic counter; numbers already used are skipped; a number
 * typed by hand is kept. Real disposable MongoDB; auth mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import Counter from "@/models/shared/Counter";
import { businessDate } from "@/lib/accounting/reportDate";
import { POST as createChallan } from "@/app/api/sales/delivery-challans/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c32-dc";
const P = `DC-${businessDate(new Date())!.slice(0, 4)}-`;
const as = (tenantId: string) => vi.mocked(auth).mockResolvedValue({ user: { id: new mongoose.Types.ObjectId().toString(), tenantId, role: "sales" } } as any);
const create = async (extra: Record<string, unknown> = {}) => {
  const res = await createChallan(new Request("http://x/", { method: "POST", body: JSON.stringify({ customer: "Acme", deliveryAddress: "Road 1", items: [{ description: "Box", quantity: 1, unit: "pcs" }], ...extra }) }));
  return { status: res.status, dcNumber: (await res.json()).challan?.dcNumber as string | undefined };
};

describe.skipIf(!run)("server-assigned delivery-challan numbers (C-32)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await DeliveryChallan.init();
  });
  beforeEach(async () => { as(T); await Promise.all([DeliveryChallan.deleteMany({}), Counter.deleteMany({})]); });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("a blank or missing number gets the next sequential number for the IST year", async () => {
    expect(await create()).toEqual({ status: 201, dcNumber: `${P}0001` });
    expect(await create({ dcNumber: "  " })).toEqual({ status: 201, dcNumber: `${P}0002` });
  });

  it("a number typed by the user is kept, and a duplicate typed number is still a 409", async () => {
    expect(await create({ dcNumber: "MANUAL-7" })).toEqual({ status: 201, dcNumber: "MANUAL-7" });
    expect((await create({ dcNumber: "MANUAL-7" })).status).toBe(409);
  });

  it("numbers already in use are skipped", async () => {
    await create({ dcNumber: `${P}0001` });
    await create({ dcNumber: `${P}0002` });
    expect((await create()).dcNumber).toBe(`${P}0003`);
  });

  it("concurrent creations get distinct numbers and all succeed", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => create()));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.dcNumber)).size).toBe(8);
  });

  it("each workspace has its own sequence", async () => {
    await create();
    as("tenant-c32-other");
    expect((await create()).dcNumber).toBe(`${P}0001`);
  });

  it("required fields are still enforced", async () => {
    expect((await create({ customer: "" })).status).toBe(400);
    expect(await DeliveryChallan.countDocuments({})).toBe(0);
  });
});
