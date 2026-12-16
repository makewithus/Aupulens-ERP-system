/**
 * INT-14 (PRD §64.12) on a real disposable MongoDB: AC-INT-14a "no route under /api/sales/online-payment-gateways
 * writes data" (every write answers 410 pointing to Connect, GET no longer seeds default gateways) and the old
 * pages redirect to /integrations. The old webhook URL landing in raw_events is ingress.testdb (oldRoute).
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import PaymentGateway from "@/models/sales/PaymentGateway";
import { LEGACY_CONNECT_REDIRECTS } from "@/lib/navigation/legacyRedirects";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int14";
const ROOT = path.resolve(__dirname, "../..");

describe.skipIf(!run)("retired surfaces (INT-14)", () => {
  beforeAll(async () => {
    await connectDB();
    vi.mocked(auth).mockResolvedValue({ user: { id: new mongoose.Types.ObjectId().toString(), tenantId: T, role: "admin" } } as never);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-14a: GET seeds nothing and hides credentials; every write is 410 and changes nothing", async () => {
    const list = await import("@/app/api/sales/online-payment-gateways/route");
    const one = await import("@/app/api/sales/online-payment-gateways/[id]/route");
    const first = await (await list.GET()).json();
    expect(first.data).toEqual([]);
    expect(await PaymentGateway.countDocuments({ tenantId: T })).toBe(0);

    const gw = await PaymentGateway.create({ tenantId: T, name: "Razorpay", provider: "razorpay", status: "connected", isDefault: false, credentials: { keySecret: "old" } });
    const before = JSON.stringify(await PaymentGateway.find({}).lean());
    for (const r of [list.POST, list.PUT, list.PATCH, list.DELETE, one.POST, one.PUT, one.PATCH, one.DELETE]) {
      const res = await r();
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ code: "GONE", location: "/integrations" });
    }
    expect(JSON.stringify(await PaymentGateway.find({}).lean())).toBe(before);
    const after = await (await list.GET()).json();
    expect(after.data).toHaveLength(1);
    expect(after.data[0]).not.toHaveProperty("credentials");
    expect(String(after.data[0]._id)).toBe(String(gw._id));
  });

  it("old pages redirect to /integrations (next.config reads the list)", () => {
    expect(LEGACY_CONNECT_REDIRECTS.map((r) => r.source).sort()).toEqual(["/crm/integrations", "/sales/payments/online-payment-settings"]);
    for (const r of LEGACY_CONNECT_REDIRECTS) {
      expect(r.destination).toBe("/integrations");
      expect(fs.existsSync(path.join(ROOT, "app", ...r.source.split("/").filter(Boolean), "page.tsx"))).toBe(true);
    }
    expect(fs.existsSync(path.join(ROOT, "app", "integrations", "page.tsx"))).toBe(true);
    expect(fs.readFileSync(path.join(ROOT, "next.config.ts"), "utf8")).toMatch(/\.\.\.LEGACY_CONNECT_REDIRECTS\b/);
  });
});
