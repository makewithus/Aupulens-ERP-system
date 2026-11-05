/**
 * Central tenant guards, with no database. Tenant comes from the server session or run context, never from arguments.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ auth: vi.fn(), create: vi.fn(), findOne: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/admin/Organization", () => ({
  default: { findOne: (...a: unknown[]) => { h.findOne(...a); return { select: () => ({ lean: async () => null }), lean: async () => null }; }, create: h.create },
}));

import { POST as createOrg } from "@/app/api/auth/org/create/route";
import { allowlistArgs, requireToolAccess, runReadTool } from "@/lib/ai/brain/catalogue";
import { callTool, registerTool, ToolPermissionDeniedError, __clearRegistryForTests } from "@/lib/aiRuntime/tools/registry";

const ctx = { tenantId: "tenant-a", runId: "r1", requestedAutonomy: "observe" as any };

beforeEach(() => {
  vi.clearAllMocks();
  __clearRegistryForTests();
  registerTool({ name: "echo", description: "t", sideEffect: "read", maxAutonomyLevel: "autonomous", category: "read", handler: async (a: any) => a } as any);
});

describe("reserved workspace names", () => {
  it.each(["default", "default-tenant", " DEFAULT "])("%j cannot be created as a workspace", async (subdomain) => {
    h.auth.mockResolvedValue({ user: { id: "u", tenantId: "tenant-a", role: "admin" } });
    const res = await createOrg({ json: async () => ({ name: "Mine", subdomain }) } as any);
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("Brain tenant scope", () => {
  it("strips a tenant from model arguments, even nested ones", () => {
    const schema = { type: "object", properties: { name: { type: "string" }, filter: { type: "object", properties: { q: { type: "string" } } } } };
    expect(allowlistArgs({ name: "x", tenantId: "tenant-b", filter: { q: "y", tenantId: "tenant-b" } }, schema)).toEqual({ name: "x", filter: { q: "y" } });
  });

  it.each(["", undefined])("refuses a tool call with no tenant (%j)", async (tenantId) => {
    // The exact reason: a later workspace check would also deny, which proves nothing about this guard.
    await expect(requireToolAccess("hr_summary", { tenantId, userId: "u", role: "admin" } as any)).rejects.toMatchObject({ message: "Workspace is required." });
    await expect(runReadTool("hr_summary", {}, { tenantId, userId: "u", role: "admin" } as any)).rejects.toMatchObject({ message: "Workspace is required." });
  });
});

describe("aiRuntime callTool tenant scope", () => {
  it("runs with the context's tenant", async () => {
    const { result } = await callTool<any>("echo", { tenantId: "tenant-a", v: 1 }, ctx).catch((e) => { throw e; });
    expect(result).toMatchObject({ tenantId: "tenant-a", v: 1 });
  });

  it("refuses arguments naming another tenant", async () => {
    await expect(callTool("echo", { tenantId: "tenant-b" }, ctx)).rejects.toBeInstanceOf(ToolPermissionDeniedError);
  });

  it.each(["", undefined])("refuses a run with no tenant (%j), rather than falling back to any workspace", async (tenantId) => {
    await expect(callTool("echo", { v: 1 }, { ...ctx, tenantId } as any)).rejects.toBeInstanceOf(ToolPermissionDeniedError);
  });
});
