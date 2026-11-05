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
import { runErpAssistant } from "@/lib/ai/erpAssistantClient";
import { tryAiMemoryFlow } from "@/lib/ai/memoryFlow";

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

  it.each([
    ["B09", "what is our cash balance and how much do customers owe us in total?", /verified cash or receivables/],
    ["B18", "how many products do we have in inventory, what is the total stock value, and are any items low on stock?", /verified stock value/],
  ])("%s: an honest fixed reply on the first pass: no list, no figures, no model call", async (_id, text, reply) => {
    const body = await ask(text, { authoritativeOnly: true });
    expect(body.handled).toBe(true);
    expect(body.message).toMatch(reply);
    expect(body.message).not.toMatch(/₹|\d/);
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("a cash-only question stays with the conversational assistant", async () => {
    expect(await ask("what is my cash balance?", { authoritativeOnly: true })).toMatchObject({ handled: false });
  });

  it("the Brain still goes first: its answer wins and the overrides never run", async () => {
    h.tryErp.mockResolvedValue({ handled: true, message: "From the Brain" });
    expect(await ask("how many employees do we have?")).toMatchObject({ message: "From the Brain" });
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("the Sidebar's first pass stays authoritative-only for everything else", async () => {
    expect(await ask("list customers", { authoritativeOnly: true })).toMatchObject({ handled: false });
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("B03 in a fresh chat: the keyword gate can't reach the route, so the first pass must answer", async () => {
    const q = "How many employees do we have and how many are on leave today?";
    const wired = vi.fn((_url: string, init: { body: string }) => POST({ json: async () => JSON.parse(init.body) } as any));
    vi.stubGlobal("fetch", wired);
    expect(await tryAiMemoryFlow({ text: q, history: [] })).toEqual({ handled: false }); // the root cause: no HR words in that gate
    expect(wired).not.toHaveBeenCalled();
    const first = await runErpAssistant({ text: q, module: "admin", requestId: "r1" });
    vi.unstubAllGlobals();
    expect(first).toMatchObject({ handled: true, message: "HR has 0 employees (0 active). 0 on leave today." });
  });

  it("B03: a role without HR access gets a clear denial, never login users or a model answer", async () => {
    h.runReadTool.mockRejectedValue(new Error("denied"));
    const res = await POST({ json: async () => ({ text: "how many employees do we have?", authoritativeOnly: true }) } as any);
    expect(res.status).toBe(500);
    expect(h.callModel).not.toHaveBeenCalled();
  });
});
