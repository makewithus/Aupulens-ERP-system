/**
 * Inventory and Finance users' stock questions go through /api/inventory/ai-memory-query. With brainFirst the Brain gets the
 * first chance, using only this session's tenant and role; when it declines, the legacy lookup carries on. Brain and models mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const read = vi.fn();
  const chain = () => { const c: any = {}; for (const k of ["populate", "sort", "limit", "select", "skip"]) c[k] = () => c; c.lean = async () => []; return c; };
  const model = () => ({ default: { countDocuments: async () => { read(); return 0; }, find: () => { read(); return chain(); }, findOne: () => chain(), aggregate: async () => [] } });
  return { auth: vi.fn(), provider: vi.fn(), brain: vi.fn(), read, model };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: h.brain }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.provider }));
vi.mock("@/models/inventory/Product", () => h.model());
vi.mock("@/models/inventory/Batch", () => h.model());
vi.mock("@/models/inventory/Warehouse", () => h.model());

import { POST } from "@/app/api/inventory/ai-memory-query/route";
import { tryAiInventoryMemoryFlow } from "@/lib/ai/inventoryMemoryFlow";

const session = (role: string) => h.auth.mockResolvedValue({ user: { id: "u1", role, tenantId: "tenant-a" } });
const post = async (body: object) => (await POST({ json: async () => body } as any)).json();
const brainReply = { handled: true, message: "From the Brain", conversationId: "c1", actions: [{ label: "Confirm", value: "confirm plan" }] };

beforeEach(() => {
  vi.clearAllMocks();
  h.provider.mockResolvedValue({ text: JSON.stringify({ entity: "product" }) });
  h.brain.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllGlobals());

describe("inventory lookup: Brain first", () => {
  it.each([["inventory", "inventory"], ["finance", "finance"]])("%s reaches the Brain before any legacy work", async (role, module) => {
    session(role);
    h.brain.mockResolvedValue(brainReply);
    const body = await post({ text: "how much stock of bolts?", brainFirst: true, conversationId: "c1", requestId: "r1" });
    expect(body).toMatchObject({ fromBrain: true, message: "From the Brain", actions: brainReply.actions });
    expect(h.brain).toHaveBeenCalledWith(expect.objectContaining({ module, role, brainOnly: true, conversationId: "c1" }));
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });

  it("the Brain gets the session's tenant, user and role, whatever the request says", async () => {
    session("inventory");
    await post({ text: "show products", brainFirst: true, tenantId: "tenant-b", userId: "someone", role: "admin" });
    expect(h.brain).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a", userId: "u1", role: "inventory" }));
  });

  it("when the Brain declines, the legacy lookup still answers", async () => {
    session("inventory");
    const body = await post({ text: "show products", brainFirst: true });
    expect(h.brain).toHaveBeenCalled();
    expect(body.fromBrain).toBeUndefined();
    expect(h.read).toHaveBeenCalled();
  });

  it("the legacy permission check still applies after the Brain declines", async () => {
    session("finance");
    h.provider.mockResolvedValue({ text: JSON.stringify({ entity: "batch" }) });
    expect((await post({ text: "show batches", brainFirst: true })).message).toMatch(/doesn't have access/);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("the Inventory screen, which doesn't ask for the Brain, stays on the legacy lookup", async () => {
    session("inventory");
    await post({ text: "show products" });
    expect(h.brain).not.toHaveBeenCalled();
    expect(h.read).toHaveBeenCalled();
  });
});

describe("inventory flow", () => {
  const wire = () => vi.stubGlobal("fetch", vi.fn((_u: string, init: { body: string }) => POST({ json: async () => JSON.parse(init.body) } as any)));

  it("carries the Brain's actions and thread back to the Sidebar", async () => {
    session("finance");
    h.brain.mockResolvedValue(brainReply);
    wire();
    const outcome = await tryAiInventoryMemoryFlow({ text: "show all stock", role: "finance", brainFirst: { conversationId: "c1", requestId: "r1" } });
    expect(outcome).toMatchObject({ handled: true, fromBrain: true, message: "From the Brain", actions: brainReply.actions, conversationId: "c1" });
  });

  it("a legacy answer stays a legacy answer", async () => {
    session("inventory");
    wire();
    const outcome = await tryAiInventoryMemoryFlow({ text: "show all stock", role: "inventory", brainFirst: { requestId: "r1" } });
    expect(outcome.fromBrain).toBeUndefined();
    expect(outcome.handled).toBe(true);
  });

  it("a role the route can't serve never calls it", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await tryAiInventoryMemoryFlow({ text: "show all stock", role: "hr", brainFirst: { requestId: "r1" } })).toEqual({ handled: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
