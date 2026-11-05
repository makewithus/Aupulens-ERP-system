/**
 * /api/sales/ai-memory-query reads many modules, and the entity is chosen by a model. Models and the provider are mocked;
 * the role check is real. Each model records any read, so a denial proves no record was queried.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const chain = (rows: any[]) => { const c: any = {}; for (const k of ["populate", "sort", "limit", "select", "skip"]) c[k] = () => c; c.lean = async () => rows; return c; };
  const read = vi.fn();
  const restricted = (rows: any[]) => ({
    default: {
      countDocuments: async () => { read(); return rows.length; },
      find: () => { read(); return chain(rows); },
      aggregate: async () => { read(); return [{ sum: 1000 }]; },
    },
  });
  return { auth: vi.fn(), model: vi.fn(), read, restricted, chain, runReadTool: vi.fn(), oppFilter: vi.fn() };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: async () => null, safeErpError: () => ({ status: 500, body: {} }) }));
vi.mock("@/lib/ai/brain/catalogue", () => ({ runReadTool: h.runReadTool }));
vi.mock("@/models/crm/Opportunity", () => ({ default: {
  countDocuments: async (f: unknown) => { h.oppFilter(f); return 15; },
  find: () => h.chain([{ deal_name: "Big Deal", stage: "Negotiation", expected_close_date: new Date() }]),
} }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.model }));
vi.mock("@/models/finance/Invoice", () => h.restricted([{ name: "BILL-1", invoiceDate: new Date(), amountTotal: 5000, status: "posted" }]));
vi.mock("@/models/finance/Expense", () => h.restricted([{ description: "Taxi", total: 700, expenseDate: new Date(), status: "approved" }]));
vi.mock("@/models/finance/PurchaseOrder", () => h.restricted([{ name: "PO-1", dateOrder: new Date(), totals: { amountTotal: 900 }, status: "approved" }]));
vi.mock("@/models/auth/User", () => h.restricted([{ name: "Secret Admin", email: "admin@x.test", role: "admin", status: "active", createdAt: new Date() }]));
vi.mock("@/models/crm/Lead", () => h.restricted([{ lead_name: "Lead One", status: "New", createdAt: new Date() }]));
vi.mock("@/models/manufacturing/ManufacturingOrder", () => h.restricted([{ header: { name: "WH/MO/2026-005" }, quantity: 30, status: "in_production" }]));

import { POST } from "@/app/api/sales/ai-memory-query/route";
import { ErpToolError } from "@/lib/ai/erpQuery";

const lookup = async (role: string, entity: string) => {
  h.auth.mockResolvedValue({ user: { id: "u", role, tenantId: "t" } });
  h.model.mockResolvedValue({ text: JSON.stringify({ entity }) });
  return (await POST({ json: async () => ({ text: `show ${entity}` }) } as any)).json();
};

beforeEach(() => vi.clearAllMocks());

describe("record search versus the totals tools", () => {
  const ask = async (role: string, extracted: object) => {
    h.auth.mockResolvedValue({ user: { id: "u", role, tenantId: "t" } });
    h.model.mockResolvedValue({ text: JSON.stringify(extracted) });
    return (await POST({ json: async () => ({ text: "question" }) } as any)).json();
  };

  it("a request to see records stays a list", async () => {
    expect((await ask("admin", { entity: "purchase_order", status: "approved", wantsToOpen: true })).message).toMatch(/PO-1/);
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("a dated total stays with the record search, which applies the dates", async () => {
    expect((await ask("admin", { entity: "purchase_order", asksForTotals: true, dateFrom: "2026-01-01" })).message).toMatch(/PO-1/);
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("a role refused the record type never reaches its totals tool", async () => {
    expect((await ask("sales", { entity: "purchase_order", asksForTotals: true })).message).toMatch(/doesn't have access/);
    expect(h.runReadTool).not.toHaveBeenCalled();
  });

  it("listing open opportunities excludes the closed stages", async () => {
    const body = await ask("admin", { entity: "crm_opportunity", status: "open", wantsToOpen: true });
    expect(h.oppFilter.mock.calls[0][0]).toMatchObject({ stage: { $nin: ["Closed Won", "Closed Lost"] } });
    expect(body.message).toMatch(/found \*\*15\*\* open opportunities/);
  });

  it("a total for a named stage stays with the stage search", async () => {
    await ask("admin", { entity: "crm_opportunity", status: "Closed Won", asksForTotals: true });
    expect(h.runReadTool).not.toHaveBeenCalled();
    expect(h.oppFilter.mock.calls[0][0]).toMatchObject({ stage: "Closed Won" });
  });

  it("if the totals tool declines, the record search answers exactly as before", async () => {
    h.runReadTool.mockRejectedValueOnce(new ErpToolError("PERMISSION_DENIED", "This module is not enabled.", 403));
    expect((await ask("admin", { entity: "purchase_order", asksForTotals: true })).message).toMatch(/PO-1/);
  });

  it("a real stage is still filtered exactly", async () => {
    await ask("admin", { entity: "crm_opportunity", status: "Negotiation", wantsToOpen: true });
    expect(h.oppFilter.mock.calls[0][0]).toMatchObject({ stage: "Negotiation" });
  });
});

describe("ai-memory-query entity permissions", () => {
  it.each([
    "vendor_bill", "expense", "purchase_order", "admin_user", "admin_task", "activity_log",
    "inventory_delivery", "inventory_receipt", "batch", "manufacturing_order",
  ])("sales cannot read %s, and nothing is queried", async (entity) => {
    const body = await lookup("sales", entity);
    expect(body).toMatchObject({ handled: true, message: "Your role doesn't have access to those records." });
    expect(h.read).not.toHaveBeenCalled();
  });

  it("no restricted data appears in the denial", async () => {
    expect(JSON.stringify(await lookup("sales", "admin_user"))).not.toMatch(/Secret Admin|admin@x\.test/);
  });

  it.each([
    ["vendor_bill", /BILL-1/], ["expense", /Taxi/], ["purchase_order", /PO-1/], ["admin_user", /Secret Admin/],
  ])("admin still reads %s", async (entity, shown) => {
    for (const role of ["admin", "master-admin"]) expect((await lookup(role, entity)).message).toMatch(shown);
  });

  it("B19: admin still reads manufacturing orders", async () => {
    expect((await lookup("admin", "manufacturing_order")).message).toMatch(/WH\/MO\/2026-005/);
  });

  it("sales keeps its CRM lookups", async () => {
    expect((await lookup("sales", "crm_lead")).message).toMatch(/Lead One/);
  });

  it("a role outside Sales is denied here too, without relying on middleware", async () => {
    expect((await lookup("hr", "vendor_bill")).message).toMatch(/doesn't have access/);
    expect((await lookup("finance", "customer")).message).toMatch(/doesn't have access/);
  });
});
