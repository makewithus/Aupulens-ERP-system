import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// C-28 regression: cron/crm/sla-check must refuse when CRON_SECRET is unset.
const { mockDbConnect, mockFind } = vi.hoisted(() => ({
  mockDbConnect: vi.fn(),
  mockFind: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: mockDbConnect }));
vi.mock("@/models/crm/Case", () => ({ default: { find: mockFind } }));
vi.mock("@/models/crm/Activity", () => ({ default: { create: vi.fn() } }));
vi.mock("@/models/crm/CrmAuditLog", () => ({ default: { create: vi.fn() } }));
vi.mock("@/lib/crm/caseNotifications", () => ({ sendCaseNotification: vi.fn() }));

import { GET } from "@/app/api/cron/crm/sla-check/route";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/cron/crm/sla-check", {
    headers: auth ? { authorization: auth } : {},
  });

describe("GET /api/cron/crm/sla-check auth (C-28)", () => {
  const original = process.env.CRON_SECRET;
  beforeEach(() => {
    vi.clearAllMocks();
    mockFind.mockResolvedValue([]);
  });
  afterEach(() => {
    if (original === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = original;
  });

  it("refuses when CRON_SECRET is unset, even with 'Bearer undefined'", async () => {
    delete process.env.CRON_SECRET;
    for (const h of ["Bearer undefined", "Bearer ", undefined]) {
      const res = await GET(req(h));
      expect(res.status).toBe(401);
    }
    expect(mockDbConnect).not.toHaveBeenCalled();
  });

  it("refuses when CRON_SECRET is empty", async () => {
    process.env.CRON_SECRET = "";
    const res = await GET(req("Bearer "));
    expect(res.status).toBe(401);
    expect(mockDbConnect).not.toHaveBeenCalled();
  });

  it("refuses an invalid secret", async () => {
    process.env.CRON_SECRET = "s3cret";
    const res = await GET(req("Bearer wrong"));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized");
    expect(mockDbConnect).not.toHaveBeenCalled();
  });

  it("runs with a valid secret", async () => {
    process.env.CRON_SECRET = "s3cret";
    const res = await GET(req("Bearer s3cret"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, count: 0 });
    expect(mockDbConnect).toHaveBeenCalledOnce();
  });

  it("keeps existing error behaviour: DB failure propagates (no swallowing)", async () => {
    process.env.CRON_SECRET = "s3cret";
    mockFind.mockRejectedValueOnce(new Error("db down"));
    await expect(GET(req("Bearer s3cret"))).rejects.toThrow("db down");
  });
});
