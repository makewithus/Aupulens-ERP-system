/**
 * Every path that can create an organization must refuse the reserved names, because AI reads merge `default` and
 * `default-tenant`. Models are mocked; each test asserts that Organization.create is never reached.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const nothing = () => ({ select: () => ({ lean: async () => null }), lean: async () => null, then: (r: (v: null) => void) => r(null) });
  return { auth: vi.fn(), create: vi.fn(async (d: any) => ({ _id: "org1", save: async () => {}, ...d })), nothing, capability: vi.fn() };
});

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/admin/Organization", () => ({ default: { findOne: () => h.nothing(), exists: async () => null, create: h.create } }));
vi.mock("@/models/auth/User", () => ({ default: { findOne: () => h.nothing(), exists: async () => null, findById: () => ({ lean: async () => ({ _id: "u", name: "Caller", email: "c@x.test", password: "hash", role: "admin" }) }), countDocuments: async () => 0, create: vi.fn(async (d: any) => ({ _id: "u1", ...d })) } }));
vi.mock("@/lib/platform/auth/adminRbac", async (actual) => ({ ...(await actual<any>()), requireCapability: h.capability }));
vi.mock("@/lib/accounting/startingChart", async (actual) => ({ ...(await actual<any>()), applyStartingChartWithRetry: vi.fn(async () => ({ created: 0 })) }));

import { isReservedSubdomain } from "@/lib/tenant/reservedSubdomains";
import { POST as orgCreate } from "@/app/api/auth/org/create/route";
import { POST as masterCreate } from "@/app/api/master-admin/tenants/route";
import { GET as masterCheck } from "@/app/api/master-admin/tenants/check/route";
import { POST as register } from "@/app/api/auth/register/route";
import { createOrganization } from "@/lib/platform/organizations/create";

const RESERVED = ["default", "default-tenant", " Default ", "DEFAULT-TENANT"];
const json = (body: object) => ({ json: async () => body, headers: new Headers(), url: "http://x/" }) as any;

beforeEach(() => vi.clearAllMocks());

describe("isReservedSubdomain", () => {
  it.each(RESERVED)("%j is reserved", (name) => expect(isReservedSubdomain(name)).toBe(true));
  it.each(["acme", "default1", "my-default", "defaulted", "tenant"])("%j is not", (name) => expect(isReservedSubdomain(name)).toBe(false));
});

describe("organization creation paths", () => {
  it.each(RESERVED)("/api/auth/org/create refuses %j", async (subdomain) => {
    h.auth.mockResolvedValue({ user: { id: "u", tenantId: "tenant-a", role: "admin" } });
    expect((await orgCreate(json({ name: "Mine", subdomain }))).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each(RESERVED)("/api/master-admin/tenants refuses %j", async (subdomain) => {
    h.auth.mockResolvedValue({ user: { id: "m", role: "master-admin" } });
    expect((await masterCreate(json({ name: "Mine", subdomain, ownerEmail: "o@x.test", ownerPassword: "password123" }))).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("the master-admin availability check doesn't offer a reserved name", async () => {
    h.auth.mockResolvedValue({ user: { id: "m", role: "master-admin" } });
    expect((await (await masterCheck({ url: "http://x/?subdomain=default" } as any)).json()).available).toBe(false);
    expect((await (await masterCheck({ url: "http://x/?subdomain=acme-new" } as any)).json()).available).toBe(true);
  });

  it.each(RESERVED)("the platform createOrganization service refuses %j", async (subdomain) => {
    await expect(createOrganization({ id: "a" } as any, { name: "Mine", subdomain, ownerEmail: "o@x.test", ownerPassword: "password123" } as any))
      .rejects.toMatchObject({ status: 400 });
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([...RESERVED, ""])("public /api/auth/register refuses %j (C-41: no joining the shared workspace)", async (subdomain) => {
    expect((await register(json({ name: "New", email: "n@x.test", phone: "9999999999", password: "password123", subdomain }))).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("control: register does create an organization for a normal name, so the test above can fail", async () => {
    await register(json({ name: "New", email: "n@x.test", phone: "9999999999", password: "password123", subdomain: "acme-new" }));
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ subdomain: "acme-new" }));
  });

  it("a normal name still passes the reservation", async () => {
    h.auth.mockResolvedValue({ user: { id: "u", tenantId: "tenant-a", role: "admin" } });
    await orgCreate(json({ name: "Mine", subdomain: "acme-new" }));
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ subdomain: "acme-new" }));
  });
});
