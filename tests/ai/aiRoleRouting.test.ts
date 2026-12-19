/**
 * Every role must reach an assistant it is allowed to use. The role lists are compared with the real middleware.ts
 * source, so a drift between them fails here instead of showing users "I couldn't complete the lookup".
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "fs";
import { SALES_LOOKUP_ROLES, tryAiMemoryFlow } from "@/lib/ai/memoryFlow";
import { INVENTORY_LOOKUP_ROLES, tryAiInventoryMemoryFlow } from "@/lib/ai/inventoryMemoryFlow";
import { assistantEndpoint } from "@/lib/ai/erpAssistantClient";
import { financeRouteAccess } from "@/lib/middleware/financeAccess";

const middleware = readFileSync("middleware.ts", "utf8");

/** Roles the middleware gate for an API prefix admits, read from its source. */
function gateRoles(prefix: string): string[] {
  // The finance gate lives in lib/middleware/financeAccess.ts (accountant/auditor added, auditor read-only).
  if (prefix === "/api/finance" || prefix === "/finance") {
    expect(middleware).toContain("financeRouteAccess(");
    return ["finance", "accountant", "auditor", "admin", "master-admin", "sales", "hr", "inventory", "crm", "user"].filter(
      (r) => financeRouteAccess(r, "POST") === "allow",
    );
  }
  const start = middleware.indexOf(`pathname.startsWith("${prefix}")`);
  expect(start, prefix).toBeGreaterThan(-1);
  const block = middleware.slice(start, middleware.indexOf("handleForbidden", start));
  return [...block.matchAll(/user\.role !== "([\w-]+)"/g)].map((m) => m[1]);
}

const allowed = () => vi.fn(async () => new Response(JSON.stringify({ success: true, handled: true, message: "looked up" })));
const invoices = "show all invoices";
const stock = "show all batches";

afterEach(() => vi.unstubAllGlobals());

describe("assistant routing by role", () => {
  it.each([
    ["sales", "/api/sales/ai-assistant"],
    ["finance", "/api/finance/ai-assistant"],
    ["hr", "/api/hr/ai-assistant"],
    ["crm", "/api/crm/ai-assistant"],
    ["inventory", "/api/inventory/ai-assistant"],
    ["manufacturing", "/api/manufacturing/ai-assistant"],
    ["project", "/api/projects/ai-assistant"],
    ["admin", "/api/admin/ai-assistant"],
    ["master-admin", "/api/admin/ai-assistant"],
  ])("%s uses %s, and middleware admits it", (role, endpoint) => {
    expect(assistantEndpoint(role)).toBe(endpoint);
    expect(gateRoles(endpoint.replace("/ai-assistant", ""))).toContain(role);
  });

  it("the lookup role lists match middleware exactly", () => {
    expect(SALES_LOOKUP_ROLES.sort()).toEqual(gateRoles("/api/sales").sort());
    expect(INVENTORY_LOOKUP_ROLES.sort()).toEqual(gateRoles("/api/inventory").sort());
  });

  it.each(["finance", "hr", "crm", "inventory", "manufacturing", "project"])("%s skips the Sales lookup, so it reaches its own assistant", async (role) => {
    const fetchSpy = allowed();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await tryAiMemoryFlow({ text: invoices, role })).toEqual({ handled: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["sales", "admin", "master-admin"])("%s keeps the Sales lookup", async (role) => {
    vi.stubGlobal("fetch", allowed());
    expect(await tryAiMemoryFlow({ text: invoices, role })).toMatchObject({ handled: true, message: "looked up" });
  });

  it.each(["sales", "hr", "crm", "manufacturing", "project"])("%s skips the Inventory lookup", async (role) => {
    const fetchSpy = allowed();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await tryAiInventoryMemoryFlow({ text: stock, role })).toEqual({ handled: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["inventory", "finance", "admin", "master-admin"])("%s keeps the Inventory lookup", async (role) => {
    vi.stubGlobal("fetch", allowed());
    expect(await tryAiInventoryMemoryFlow({ text: stock, role })).toMatchObject({ handled: true });
  });

  it("callers that pass no role keep today's behaviour (the module pages)", async () => {
    vi.stubGlobal("fetch", allowed());
    expect(await tryAiMemoryFlow({ text: invoices })).toMatchObject({ handled: true });
  });
});
