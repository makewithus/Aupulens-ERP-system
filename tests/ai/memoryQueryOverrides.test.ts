/**
 * Legacy /api/sales/ai-memory-query with the Brain declining (tryErpAssistant returns null): B03 and B09
 * must not fall into its login-user or customer-balance search.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ auth: vi.fn(), runReadTool: vi.fn(), callModel: vi.fn(), tryErp: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: h.tryErp, safeErpError: () => ({ status: 500, body: { success: false } }) }));
vi.mock("@/lib/ai/brain/catalogue", () => ({ runReadTool: h.runReadTool }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "starter", aiSettings: {} }), callClaudeForTenant: h.callModel }));

import { POST } from "@/app/api/sales/ai-memory-query/route";

const ask = async (text: string, extra: Record<string, unknown> = {}) =>
  (await POST({ json: () => Promise.resolve({ text, ...extra }) } as any)).json();

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "u1", role: "admin", tenantId: "t1" } });
  h.tryErp.mockResolvedValue(null);
  h.runReadTool.mockResolvedValue({ rows: [{ totalEmployees: 0, activeEmployees: 0, onLeaveToday: 0 }] });
});

describe("ai-memory-query overrides when the Brain declines", () => {
  it("B03: answers from the role-checked HR summary, with no model call", async () => {
    const body = await ask("how many employees do we have and how many are on leave today?");
    expect(h.runReadTool).toHaveBeenCalledWith("hr_summary", {}, { tenantId: "t1", userId: "u1", role: "admin" });
    expect(body).toMatchObject({ handled: true, message: "HR has 0 employees (0 active). 0 on leave today." });
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("B03: a model that maps employees to login users is not followed", async () => {
    h.callModel.mockResolvedValue({ text: '{"entity":"admin_user","wantsToOpen":true}' });
    expect(await ask("list our employees")).toMatchObject({ handled: false });
  });

  it("B09: declines, so no customer balances are shown, with no model call", async () => {
    expect(await ask("what is our cash balance and how much do customers owe us in total?")).toMatchObject({ handled: false });
    expect(h.callModel).not.toHaveBeenCalled();
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("the Brain still goes first: its answer wins and the overrides never run", async () => {
    h.tryErp.mockResolvedValue({ handled: true, message: "From the Brain" });
    expect(await ask("how many employees do we have?")).toMatchObject({ message: "From the Brain" });
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("the Sidebar's first pass stays authoritative-only", async () => {
    expect(await ask("how many employees do we have?", { authoritativeOnly: true })).toMatchObject({ handled: false });
    expect(h.runReadTool).not.toHaveBeenCalled();
  });
});
