/**
 * Phase 3 A-09: /api/manufacturing/analytics runs its pipelines on a real MongoDB and groups shipments by IST month.
 * Expected months are written out by hand. Run under TZ=UTC and TZ=Asia/Kolkata. Auth is mocked; the database is real.
 * Skipped unless QA_RUN_DB_TESTS=1 (disposable local MongoDB only).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "u", role: "manufacturing", tenantId: "tenant-phase3-mfg-analytics" } }) }));

import connectDB from "@/lib/db";
import Shipment from "@/models/manufacturing/Shipment";
import { GET } from "@/app/api/manufacturing/analytics/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-phase3-mfg-analytics";
// "Now" is 15 Nov 2026 IST, so the window starts 00:00 IST 1 May 2026 = 2026-04-30T18:30:00Z.
const NOW = new Date("2026-11-15T06:00:00.000Z");

const SHIPMENTS: Array<[string, string]> = [
  ["2026-04-30T18:29:59.000Z", "pending"], // 23:59:59 IST 30 Apr: before the window
  ["2026-04-30T18:30:00.000Z", "pending"], // 00:00 IST 1 May: May
  ["2026-10-31T18:29:59.000Z", "delivered"], // 23:59:59 IST 31 Oct: October
  ["2026-10-31T20:00:00.000Z", "in-transit"], // 01:30 IST 1 Nov: November (October on a UTC server before A-07)
  ["2026-11-10T09:00:00.000Z", "in-transit"],
  ["2026-11-10T09:00:00.000Z", "cancelled"],
];

describe.skipIf(!run)(`manufacturing analytics on the DB (TZ=${process.env.TZ ?? "default"})`, () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Shipment.deleteMany({ tenantId: { $in: [T, "other-tenant"] } });
    const doc = (at: string, status: string, tenantId = T, i = 0) => ({
      tenantId, shipmentNumber: `SH-${tenantId}-${i}`, customerName: "C", origin: "A", destination: "B",
      freightProvider: "F", shipmentType: "air", weight: 1, volume: 1, items: [], totalValue: 1, currency: "INR",
      status, createdAt: new Date(at), updatedAt: new Date(at),
    });
    // Raw insert keeps the chosen createdAt (Mongoose timestamps would overwrite it).
    await Shipment.collection.insertMany([
      ...SHIPMENTS.map(([at, status], i) => doc(at, status, T, i)),
      doc("2026-11-10T09:00:00.000Z", "pending", "other-tenant", 99),
    ]);
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await Shipment.deleteMany({ tenantId: { $in: [T, "other-tenant"] } });
  });

  it("counts shipments per IST month inside the window, tenant-scoped, with statuses labelled", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.shipments).toEqual([
      { month: "May", period: "2026-05", count: 1 },
      { month: "Oct", period: "2026-10", count: 1 },
      { month: "Nov", period: "2026-11", count: 3 },
    ]);
    expect(body.costs).toBeUndefined();
    const status = Object.fromEntries(body.status.map((s: any) => [s.name, s.value]));
    expect(status).toEqual({ Pending: 1, Delivered: 1, "In Transit": 2, cancelled: 1 });
  });
});
