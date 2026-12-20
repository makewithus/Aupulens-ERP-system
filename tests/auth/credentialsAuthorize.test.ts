import { describe, it, expect, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import * as signupTokenModule from "@/lib/auth/signupToken";

// Mock connectDB so it doesn't try to connect to a real database
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

// Capture NextAuth config passed to NextAuth()
const captured = vi.hoisted(() => ({ cfg: null as any }));
vi.mock("next-auth", () => ({
  CredentialsSignin: class CredentialsSignin extends Error { code = "credentials"; },
  default: (cfg: any) => {
    captured.cfg = cfg;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  },
}));
vi.mock("next-auth/providers/credentials", () => ({ default: (o: any) => o }));
vi.mock("next-auth/providers/google", () => ({ default: (o: any) => o }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: (o: any) => o }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import "@/auth";

describe("Credentials Provider: authorize() authentication & security", () => {
  let authorize: (credentials: Record<string, any>) => Promise<any>;

  beforeEach(() => {
    vi.clearAllMocks();
    authorize = captured.cfg.providers.find((p: any) => p.name === "Credentials").authorize;
  });

  it("returns null when credentials are missing email or password", async () => {
    expect(await authorize({ email: "", password: "pwd" })).toBeNull();
    expect(await authorize({ email: "a@b.com", password: "" })).toBeNull();
    expect(await authorize(null as any)).toBeNull();
  });

  it("returns null when user is not found in database", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue(null);
    const result = await authorize({ email: "unknown@example.com", password: "pwd", tenantId: "acme" });
    expect(result).toBeNull();
  });

  it("rejects with Tenant Mismatch error when user tenantId does not match requested tenant", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      email: "user@example.com",
      tenantId: "tenant-a",
      role: "sales",
    } as any);

    await expect(
      authorize({ email: "user@example.com", password: "pwd", tenantId: "tenant-b" })
    ).rejects.toThrow(/You do not have access to this organization workspace/);
  });

  it("rejects when the organization is inactive or suspended", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      email: "user@example.com",
      tenantId: "tenant-a",
      role: "sales",
    } as any);
    vi.spyOn(Organization, "findOne").mockResolvedValue({
      subdomain: "tenant-a",
      isActive: false,
      status: "suspended",
    } as any);

    await expect(
      authorize({ email: "user@example.com", password: "pwd", tenantId: "tenant-a" })
    ).rejects.toThrow(/workspace is suspended/);
  });

  it("returns null on wrong password", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      email: "user@example.com",
      tenantId: "tenant-a",
      role: "sales",
      password: "hashed-password",
      status: "active",
    } as any);
    vi.spyOn(Organization, "findOne").mockResolvedValue({ subdomain: "tenant-a", isActive: true } as any);
    vi.spyOn(bcrypt, "compare").mockResolvedValue(false as never);

    const result = await authorize({ email: "user@example.com", password: "wrong-password", tenantId: "tenant-a" });
    expect(result).toBeNull();
  });

  it("rejects deactivated user account even with correct password", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      email: "user@example.com",
      tenantId: "tenant-a",
      role: "sales",
      password: "hashed-password",
      status: "inactive",
    } as any);
    vi.spyOn(Organization, "findOne").mockResolvedValue({ subdomain: "tenant-a", isActive: true } as any);
    vi.spyOn(bcrypt, "compare").mockResolvedValue(true as never);

    await expect(
      authorize({ email: "user@example.com", password: "correct-password", tenantId: "tenant-a" })
    ).rejects.toThrow(/account has been deactivated/);
  });

  it("authenticates successfully with valid bcrypt password and returns session user payload", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      _id: "507f1f77bcf86cd799439011",
      name: "Alice Smith",
      email: "alice@example.com",
      tenantId: "tenant-a",
      role: "finance",
      permissions: ["invoices.read", "invoices.create"],
      password: "hashed-password",
      status: "active",
    } as any);
    vi.spyOn(Organization, "findOne").mockResolvedValue({ subdomain: "tenant-a", isActive: true } as any);
    vi.spyOn(bcrypt, "compare").mockResolvedValue(true as never);

    const result = await authorize({ email: "alice@example.com", password: "correct-password", tenantId: "tenant-a" });
    expect(result).toEqual({
      id: "507f1f77bcf86cd799439011",
      name: "Alice Smith",
      email: "alice@example.com",
      role: "finance",
      tenantId: "tenant-a",
      permissions: ["invoices.read", "invoices.create"],
    });
  });

  it("authenticates via single-use signup token (C-24) when present", async () => {
    vi.spyOn(User, "findOne").mockResolvedValue({
      _id: "507f1f77bcf86cd799439012",
      name: "New Admin",
      email: "admin@example.com",
      tenantId: "tenant-new",
      role: "admin",
      tempToken: "hash-in-db",
      status: "active",
    } as any);
    vi.spyOn(Organization, "findOne").mockResolvedValue({ subdomain: "tenant-new", isActive: true } as any);
    vi.spyOn(signupTokenModule, "consumeSignupToken").mockResolvedValue(true);

    const result = await authorize({ email: "admin@example.com", password: "raw-temp-token", tenantId: "tenant-new" });
    expect(result).toEqual({
      id: "507f1f77bcf86cd799439012",
      name: "New Admin",
      email: "admin@example.com",
      role: "admin",
      tenantId: "tenant-new",
      permissions: [],
    });
  });
});

