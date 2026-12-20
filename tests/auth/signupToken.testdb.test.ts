/**
 * C-24: the signup auto-login token is random (crypto), stored only as a SHA-256 hash, and consumed atomically
 * exactly once by the real Credentials `authorize` in auth.ts. Password (bcrypt) login is unchanged.
 * Real disposable MongoDB; only the NextAuth wrapper is mocked so the real authorize can be called.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import { POST as register } from "@/app/api/auth/register/route";
import { createSignupToken, hashSignupToken } from "@/lib/auth/signupToken";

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

const run = process.env.QA_RUN_DB_TESTS === "1";
const TENANT = "acme-c24";
const EMAIL = "owner@c24.test";
const PASSWORD = "password123";
const req = (body: object) => ({ json: async () => body, headers: new Headers() }) as any;

let authorize: (c: Record<string, string>) => Promise<any>;
const login = (password: string) => authorize({ email: EMAIL, password, tenantId: TENANT, portal: "/auth/admin" });
const stored = async () => User.findOne({ tenantId: TENANT, email: EMAIL }).select("tempToken tempTokenExpiry").lean();
/** Gives the test user a fresh token (as the register route would) and returns the raw value. */
const issue = async (expiresInMs = 60_000) => {
  const { token, tokenHash } = createSignupToken();
  await User.updateOne({ tenantId: TENANT, email: EMAIL }, { $set: { tempToken: tokenHash, tempTokenExpiry: new Date(Date.now() + expiresInMs) } });
  return token;
};

describe.skipIf(!run)("signup auto-login token (C-24)", () => {
  let signupToken: string;

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Promise.all([Organization.init(), User.init()]);
    await import("@/auth");
    authorize = captured.cfg.providers.find((p: any) => p.name === "Credentials").authorize;
    const res = await register(req({ name: "N", email: EMAIL, phone: "9999999999", password: PASSWORD, companyName: "Acme", subdomain: TENANT }));
    expect(res.status).toBe(201);
    signupToken = (await res.json()).tempToken;
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("register returns a 256-bit random token and stores only its SHA-256 hash", async () => {
    expect(signupToken).toMatch(/^[0-9a-f]{64}$/);
    const user = await stored();
    expect(user!.tempToken).toBe(hashSignupToken(signupToken));
    expect(user!.tempToken).not.toBe(signupToken);
    expect(+user!.tempTokenExpiry! - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(createSignupToken().token).not.toBe(createSignupToken().token);
  });

  it("the token signs in once, then is gone", async () => {
    const first = await login(signupToken);
    expect(first).toMatchObject({ email: EMAIL, tenantId: TENANT, role: "admin" });
    const user = await stored();
    expect(user!.tempToken).toBeUndefined();
    expect(user!.tempTokenExpiry).toBeUndefined();
    expect(await login(signupToken)).toBeNull();
  });

  it("concurrent uses of one token: exactly one succeeds", async () => {
    const token = await issue();
    const results = await Promise.all(Array.from({ length: 5 }, () => login(token)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("an expired token is refused", async () => {
    const token = await issue(-1000);
    expect(await login(token)).toBeNull();
  });

  it("a wrong token is refused and leaves the real one usable", async () => {
    const token = await issue();
    expect(await login(createSignupToken().token)).toBeNull();
    expect(await login(hashSignupToken(token))).toBeNull(); // knowing the stored hash is not enough
    expect(await login(token)).not.toBeNull();
  });

  it("an old plain-text token (stored before C-24) is refused", async () => {
    const legacy = "autologin_abc123def456";
    await User.updateOne({ tenantId: TENANT, email: EMAIL }, { $set: { tempToken: legacy, tempTokenExpiry: new Date(Date.now() + 60_000) } });
    expect(await login(legacy)).toBeNull();
  });

  it("password (bcrypt) login still works, also while a token is outstanding, and keeps the token", async () => {
    await User.updateOne({ tenantId: TENANT, email: EMAIL }, { $unset: { tempToken: 1, tempTokenExpiry: 1 } });
    expect(await login(PASSWORD)).toMatchObject({ email: EMAIL, tenantId: TENANT });
    expect(await login("wrong-password")).toBeNull();
    const token = await issue();
    expect(await login(PASSWORD)).not.toBeNull();
    expect((await stored())!.tempToken).toBe(hashSignupToken(token));
  });
});
