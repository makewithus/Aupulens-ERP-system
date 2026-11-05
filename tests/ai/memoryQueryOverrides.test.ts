/**
 * Legacy /api/sales/ai-memory-query with the Brain declining (tryErpAssistant returns null): B03 and B09
 * must not fall into its login-user or customer-balance search.
 */
import { ErpToolError } from "@/lib/ai/erpQuery";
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

  const POSITION = { cash: null, receivables: 2000, receivableInvoices: 3, overdueReceivables: 500, overdueInvoices: 1, financeInvoiceReceivables: null, financeInvoices: 0, ledgerReceivables: null, payables: null, payableBills: 0, ledgerPayables: null };
  const INVENTORY = { productCount: 2, stockValue: 130, lowStockCount: 1, lowStockThreshold: 5, lowestProducts: [{ name: "Widget", onHand: 3 }] };

  it.each([
    ["B09", "what is our cash balance and how much do customers owe us in total?", "finance_position", POSITION, /no posted cash activity[\s\S]*₹2,000 across 3 unpaid invoices[\s\S]*no vendor bills/],
    ["B09 cash only", "what is my cash balance?", "finance_position", POSITION, /no posted cash activity/],
    ["B18", "how many products do we have in inventory, what is the total stock value, and are any items low on stock?", "inventory_summary", INVENTORY, /2 products, total stock value ₹130, 1 low on stock[\s\S]*Widget: 3/],
  ])("%s: real figures from the tool on the first pass, no list, no model call", async (_id, text, tool, row, reply) => {
    h.runReadTool.mockResolvedValue({ rows: [row] });
    const body = await ask(text, { authoritativeOnly: true });
    expect(h.runReadTool).toHaveBeenCalledWith(tool, {}, { tenantId: "t1", userId: "u1", role: "admin" });
    expect(body.handled).toBe(true);
    expect(body.message).toMatch(reply);
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("a role that can't see the figures is told so, with no model answer", async () => {
    h.runReadTool.mockRejectedValue(new ErpToolError("PERMISSION_DENIED", "Your role doesn't include finance.", 403));
    expect(await ask("what is the total receivables?", { authoritativeOnly: true })).toMatchObject({ handled: true, message: "Your role doesn't include finance." });
    expect(h.callModel).not.toHaveBeenCalled();
  });

  describe("whole-set questions use the authoritative totals tool", () => {
    const pipeline = { openCount: 15, openValue: 112200000, closedWonCount: 3, closedLostCount: 0, stages: [{ stage: "Negotiation", count: 15, value: 112200000 }] };
    const orders = { totalCount: 8, totalValue: 1321600, statuses: [{ status: "posted", count: 4, value: 708000 }, { status: "approved", count: 4, value: 613600 }], vendors: [], unlinkedCount: 8, unlinkedValue: 1321600 };
    const extracted = (o: object) => h.callModel.mockResolvedValue({ text: JSON.stringify(o) });

    it("B02: open count and pipeline value, Closed Won excluded", async () => {
      extracted({ entity: "crm_opportunity", asksForTotals: true, status: "open" });
      h.runReadTool.mockResolvedValue({ rows: [pipeline] });
      const body = await ask("how many open opportunities do we have in CRM and what is the total pipeline value?");
      expect(h.runReadTool).toHaveBeenCalledWith("pipeline_summary", {}, { tenantId: "t1", userId: "u1", role: "admin" });
      expect(body.message).toMatch(/15 open opportunities, pipeline value ₹11,22,00,000[\s\S]*Excludes 3 Closed Won/);
    });

    it("B08: a status in the question doesn't shrink the answer to that status", async () => {
      extracted({ entity: "purchase_order", asksForTotals: true, status: "approved" });
      h.runReadTool.mockResolvedValue({ rows: [orders] });
      const body = await ask("how many purchase orders do we have, how many are approved and what is their total value?");
      expect(h.runReadTool).toHaveBeenCalledWith("purchase_order_summary", {}, { tenantId: "t1", userId: "u1", role: "admin" });
      expect(body.message).toMatch(/8 purchase orders, total ₹13,21,600[\s\S]*posted: 4, ₹7,08,000[\s\S]*approved: 4, ₹6,13,600[\s\S]*8 purchase orders \(₹13,21,600\) have no linked vendor/);
      expect(body.message).not.toMatch(/Unknown/);
    });

    it("a tool failure is an error, never a model answer", async () => {
      extracted({ entity: "purchase_order", asksForTotals: true });
      h.runReadTool.mockRejectedValue(new Error("down"));
      const res = await POST({ json: async () => ({ text: "how many purchase orders do we have?" }) } as any);
      expect(res.status).toBe(500);
      expect(h.callModel).toHaveBeenCalledTimes(1); // the extraction only
    });

    it("zero products gives the three zeros and says health can't be assessed", async () => {
      h.runReadTool.mockResolvedValue({ rows: [{ productCount: 0, stockValue: 0, lowStockCount: 0, lowStockThreshold: 5, lowestProducts: [] }] });
      const body = await ask("what is the total stock value?", { authoritativeOnly: true });
      expect(body.message).toBe("Products: 0\nStock value: ₹0\nLow-stock products: 0\nStock health: can't be assessed, because no inventory products are recorded.");
    });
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
