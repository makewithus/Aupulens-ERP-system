import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockAuth, mockConnectDB, mockUserFindOneAndUpdate, mockUserFindOneAndDelete, mockUserFindOne, mockEmployeeFindOne } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockConnectDB: vi.fn().mockResolvedValue(undefined),
  mockUserFindOneAndUpdate: vi.fn(),
  mockUserFindOneAndDelete: vi.fn(),
  mockUserFindOne: vi.fn(),
  mockEmployeeFindOne: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: mockConnectDB }));
vi.mock("@/models/auth/User", () => ({
  default: {
    findOneAndUpdate: mockUserFindOneAndUpdate,
    findOneAndDelete: mockUserFindOneAndDelete,
    findOne: mockUserFindOne,
  },
}));
vi.mock("@/models/hr/Employee", () => ({
  default: { findOne: mockEmployeeFindOne },
}));
vi.mock("@/models/hr/Department", () => ({
  default: { findOne: vi.fn() },
}));

import { PATCH, DELETE } from "@/app/api/users/[id]/route";

const makeReq = (method: "PATCH" | "DELETE", body?: object) =>
  new NextRequest("http://localhost/api/users/user-123", {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SEC-02: User [id] route tenant security & requireTenantId", () => {
  it("PATCH returns 401 and NEVER queries User when session lacks tenantId", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin" } }); // No tenantId!

    const res = await PATCH(makeReq("PATCH", { name: "New Name" }), { params: Promise.resolve({ id: "user-123" }) });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toMatch(/tenant context missing/i);
    expect(mockUserFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockConnectDB).not.toHaveBeenCalled();
  });

  it("DELETE returns 401 and NEVER queries User when session lacks tenantId", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin" } }); // No tenantId!

    const res = await DELETE(makeReq("DELETE"), { params: Promise.resolve({ id: "user-123" }) });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toMatch(/tenant context missing/i);
    expect(mockUserFindOneAndDelete).not.toHaveBeenCalled();
    expect(mockConnectDB).not.toHaveBeenCalled();
  });

  it("PATCH rejects non-admin users with 401 Unauthorized", async () => {
    mockAuth.mockResolvedValue({ user: { id: "sales-1", role: "sales", tenantId: "tenant-a" } });

    const res = await PATCH(makeReq("PATCH", { name: "New Name" }), { params: Promise.resolve({ id: "user-123" }) });
    expect(res.status).toBe(401);
    expect(mockUserFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("DELETE rejects non-admin users with 401 Unauthorized", async () => {
    mockAuth.mockResolvedValue({ user: { id: "finance-1", role: "finance", tenantId: "tenant-a" } });

    const res = await DELETE(makeReq("DELETE"), { params: Promise.resolve({ id: "user-123" }) });
    expect(res.status).toBe(401);
    expect(mockUserFindOneAndDelete).not.toHaveBeenCalled();
  });

  it("PATCH scopes update strictly to session tenant and strips forged tenantId / password", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin", tenantId: "tenant-alpha" } });
    mockUserFindOneAndUpdate.mockReturnValue({
      select: vi.fn().mockResolvedValue({ _id: "user-123", tenantId: "tenant-alpha", name: "Updated Name" }),
    });
    mockEmployeeFindOne.mockResolvedValue(null);

    const res = await PATCH(
      makeReq("PATCH", {
        name: "Updated Name",
        tenantId: "forged-tenant-beta",
        password: "forged-password",
        _id: "forged-id",
      }),
      { params: Promise.resolve({ id: "user-123" }) }
    );

    expect(res.status).toBe(200);
    // Verifies filter enforces the caller's session tenantId:
    expect(mockUserFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "user-123", tenantId: "tenant-alpha" },
      { $set: { name: "Updated Name" } },
      expect.objectContaining({ new: true, runValidators: true })
    );
  });

  it("PATCH returns 404 when attempting to update a user belonging to another tenant", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin", tenantId: "tenant-alpha" } });
    // Returns null because user-456 belongs to tenant-beta, not tenant-alpha
    mockUserFindOneAndUpdate.mockReturnValue({
      select: vi.fn().mockResolvedValue(null),
    });

    const res = await PATCH(
      makeReq("PATCH", { name: "Updated Name" }),
      { params: Promise.resolve({ id: "user-foreign" }) }
    );

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("User not found");
    expect(mockUserFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "user-foreign", tenantId: "tenant-alpha" },
      expect.anything(),
      expect.anything()
    );
  });

  it("DELETE scopes removal strictly to session tenant and returns 404 for cross-tenant target", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin", tenantId: "tenant-alpha" } });
    mockUserFindOneAndDelete.mockResolvedValue(null); // User belongs to tenant-beta

    const res = await DELETE(makeReq("DELETE"), { params: Promise.resolve({ id: "user-foreign" }) });
    expect(res.status).toBe(404);
    expect(mockUserFindOneAndDelete).toHaveBeenCalledWith({ _id: "user-foreign", tenantId: "tenant-alpha" });
  });

  it("DELETE successfully removes user when tenant matches", async () => {
    mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "admin", tenantId: "tenant-alpha" } });
    mockUserFindOneAndDelete.mockResolvedValue({ _id: "user-123", tenantId: "tenant-alpha" });

    const res = await DELETE(makeReq("DELETE"), { params: Promise.resolve({ id: "user-123" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("User deleted successfully");
    expect(mockUserFindOneAndDelete).toHaveBeenCalledWith({ _id: "user-123", tenantId: "tenant-alpha" });
  });
});

