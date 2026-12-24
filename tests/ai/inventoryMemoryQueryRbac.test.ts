/**
 * /api/inventory/ai-memory-query must give each role what that entity's own screen route gives it. Models and the
 * provider are mocked; the role check is real. Each model records any read, so a denial proves no record was queried.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const read = vi.fn();
  const chain = () => { const c: any = {}; for (const k of ["populate", "sort", "limit", "select", "skip"]) c[k] = () => c; c.lean = async () => []; return c; };
  const model = () => ({
    default: {
      countDocuments: async () => { read(); return 0; },
      find: () => { read(); return chain(); },
      findOne: () => chain(),
      aggregate: async () => { read(); return []; },
    },
  });
  return { auth: vi.fn(), provider: vi.fn(), read, model };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/platform/featureFlags", async (orig) => ({ ...(await orig<object>()), isKernelModuleEnabled: async () => false })); // no database here
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: async () => null }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.provider }));
vi.mock("@/lib/inventory/summaryMetrics", () => ({ LOW_STOCK_THRESHOLD: 5, inventoryMetrics: async () => ({ productCount: 1, totalValue: 0, lowStockCount: 0, lowestStock: [] }) }));
vi.mock("@/models/inventory/Product", () => h.model());
vi.mock("@/models/inventory/Batch", () => h.model());
vi.mock("@/models/inventory/Warehouse", () => h.model());
vi.mock("@/models/inventory/StockTransfer", () => h.model());
vi.mock("@/models/manufacturing/ManufacturingOrder", () => h.model());
vi.mock("@/models/inventory/StockMove", () => h.model());
vi.mock("@/models/inventory/InventoryOrder", () => h.model());
vi.mock("@/models/inventory/InventoryItem", () => h.model());
vi.mock("@/models/sales/Customer", () => h.model());

import { POST } from "@/app/api/inventory/ai-memory-query/route";

const DENIED = "Your role doesn't have access to those records.";
const SCREEN_RESTRICTED = ["batch", "warehouse", "inventory_order", "alert"];
const OPEN_TO_FINANCE = ["product", "receipt", "delivery", "manufacturing_order", "return", "stock_move"];

const lookup = async (role: string, entity: string) => {
  h.auth.mockResolvedValue({ user: { id: "u", role, tenantId: "t" } });
  h.provider.mockResolvedValue({ text: JSON.stringify({ entity }) });
  return (await POST({ json: async () => ({ text: `show ${entity}` }) } as any)).json();
};

beforeEach(() => vi.clearAllMocks());

describe("inventory ai-memory-query entity permissions", () => {
  it.each(SCREEN_RESTRICTED)("finance cannot read %s, as on its screen route, and nothing is queried", async (entity) => {
    expect(await lookup("finance", entity)).toMatchObject({ handled: true, message: DENIED });
    expect(h.read).not.toHaveBeenCalled();
  });

  it.each(OPEN_TO_FINANCE)("finance keeps %s, which its screen route allows", async (entity) => {
    expect((await lookup("finance", entity)).message).not.toBe(DENIED);
    expect(h.read).toHaveBeenCalled();
  });

  it.each([...SCREEN_RESTRICTED, ...OPEN_TO_FINANCE])("inventory and admin keep %s", async (entity) => {
    for (const role of ["inventory", "admin", "master-admin"]) {
      vi.clearAllMocks();
      expect((await lookup(role, entity)).message).not.toBe(DENIED);
      expect(h.read).toHaveBeenCalled();
    }
  });

  it.each(["sales", "hr", "crm", "manufacturing", "project"])("%s is denied every entity here, without relying on middleware", async (role) => {
    for (const entity of [...SCREEN_RESTRICTED, ...OPEN_TO_FINANCE]) expect((await lookup(role, entity)).message).toBe(DENIED);
    expect(h.read).not.toHaveBeenCalled();
  });
});
