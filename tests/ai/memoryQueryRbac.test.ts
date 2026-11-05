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
  return { auth: vi.fn(), model: vi.fn(), read, restricted };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: async () => null, safeErpError: () => ({ status: 500, body: {} }) }));
vi.mock("@/lib/ai/brain/catalogue", () => ({ runReadTool: vi.fn() }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.model }));
vi.mock("@/models/finance/Invoice", () => h.restricted([{ name: "BILL-1", invoiceDate: new Date(), amountTotal: 5000, status: "posted" }]));
vi.mock("@/models/finance/Expense", () => h.restricted([{ description: "Taxi", total: 700, expenseDate: new Date(), status: "approved" }]));
vi.mock("@/models/finance/PurchaseOrder", () => h.restricted([{ name: "PO-1", dateOrder: new Date(), totals: { amountTotal: 900 }, status: "approved" }]));
vi.mock("@/models/auth/User", () => h.restricted([{ name: "Secret Admin", email: "admin@x.test", role: "admin", status: "active", createdAt: new Date() }]));
vi.mock("@/models/crm/Lead", () => h.restricted([{ lead_name: "Lead One", status: "New", createdAt: new Date() }]));
vi.mock("@/models/manufacturing/ManufacturingOrder", () => h.restricted([{ header: { name: "WH/MO/2026-005" }, quantity: 30, status: "in_production" }]));

import { POST } from "@/app/api/sales/ai-memory-query/route";

const lookup = async (role: string, entity: string) => {
  h.auth.mockResolvedValue({ user: { id: "u", role, tenantId: "t" } });
  h.model.mockResolvedValue({ text: JSON.stringify({ entity }) });
  return (await POST({ json: async () => ({ text: `show ${entity}` }) } as any)).json();
};

beforeEach(() => vi.clearAllMocks());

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
