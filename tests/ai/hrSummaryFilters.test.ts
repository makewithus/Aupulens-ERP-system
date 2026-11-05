/**
 * hr_summary with MOCKED models (no database): checks the exact queries, day boundaries, zero results and role gate.
 * Real-database coverage is the existing "reports real-time workforce metrics via hr_summary" test in brain.test.ts,
 * which needs a disposable MongoDB and does not cover onLeaveToday.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ employeeCount: vi.fn(), departmentCount: vi.fn(), leaveCount: vi.fn(), leaveDistinct: vi.fn() }));
vi.mock("@/models/hr/Employee", () => ({ default: { countDocuments: h.employeeCount } }));
vi.mock("@/models/hr/Department", () => ({ default: { countDocuments: h.departmentCount } }));
vi.mock("@/models/hr/Attendance", () => ({ default: {} }));
vi.mock("@/models/hr/LeaveRequest", () => ({ default: { countDocuments: h.leaveCount, distinct: h.leaveDistinct } }));

import { hr, onLeaveTodayFilter } from "@/lib/ai/brain/modules/hr";
import { requireCommandAccess } from "@/lib/ai/commandAccess";

const run = () => (hr as any).read.hr_summary.run({}, { tenantId: "t1", userId: "u1", role: "hr" });
// How a date-only leave is stored by POST /api/hr/leave.
const leave = (start: string, end: string) => ({ startDate: new Date(start), endDate: new Date(end) });
const matches = (doc: { startDate: Date; endDate: Date }, now: string) => {
  const f = onLeaveTodayFilter("t1", new Date(now));
  return doc.startDate <= f.startDate.$lte && doc.endDate >= f.endDate.$gte;
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const m of [h.employeeCount, h.departmentCount, h.leaveCount]) m.mockResolvedValue(0);
  h.leaveDistinct.mockResolvedValue([]);
});

describe("hr_summary (mocked models)", () => {
  it("reports zeros as numbers when HR is empty", async () => {
    expect((await run()).rows[0]).toMatchObject({ totalEmployees: 0, activeEmployees: 0, onLeaveToday: 0 });
  });

  it("every query is tenant-scoped, and leave uses approved requests only", async () => {
    await run();
    for (const [filter] of [...h.employeeCount.mock.calls, ...h.departmentCount.mock.calls, ...h.leaveCount.mock.calls]) expect(filter.tenantId).toBe("t1");
    const [field, filter] = h.leaveDistinct.mock.calls[0];
    expect(field).toBe("employeeId");
    expect(filter).toMatchObject({ tenantId: "t1", status: "approved" });
  });

  it("counts a person once even with two overlapping approved requests", async () => {
    h.leaveDistinct.mockResolvedValue(["e1"]);
    expect((await run()).rows[0].onLeaveToday).toBe(1);
  });

  it.each([
    ["single day, midday IST", leave("2026-11-05", "2026-11-05"), "2026-11-05T06:30:00Z", true],
    ["single day, just after IST midnight (UTC is still yesterday)", leave("2026-11-05", "2026-11-05"), "2026-11-04T18:31:00Z", true],
    ["single day, last minute of the IST day", leave("2026-11-05", "2026-11-05"), "2026-11-05T18:29:00Z", true],
    ["the next IST day has started", leave("2026-11-05", "2026-11-05"), "2026-11-05T18:31:00Z", false],
    ["leave starts tomorrow", leave("2026-11-06", "2026-11-07"), "2026-11-05T06:30:00Z", false],
    ["leave ended yesterday", leave("2026-11-03", "2026-11-04"), "2026-11-05T06:30:00Z", false],
    ["multi-day leave in progress", leave("2026-11-03", "2026-11-07"), "2026-11-05T06:30:00Z", true],
  ])("%s", (_name, doc, now, expected) => {
    expect(matches(doc, now)).toBe(expected);
  });

  it("a role outside HR is denied before any workspace lookup", async () => {
    await expect(requireCommandAccess("hr", "sales", "t1")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});
