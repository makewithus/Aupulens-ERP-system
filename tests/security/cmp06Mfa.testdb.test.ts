import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextResponse } from "next/server";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { auth } from "@/auth";
import User from "@/models/auth/User";
import TenantSecuritySettings from "@/models/security/TenantSecuritySettings";
import { encryptVersioned } from "@/lib/crypto";
import { generateTotpCode, generateTotpSecret } from "@/lib/platform/auth/totp";
import { consumeUserMfaCode, verifyUserPasswordWithLockout } from "@/lib/security/tenantSecurity";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { POST as mfaPost } from "@/app/api/security/mfa/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const req = (url: string, init?: RequestInit) => new Request(url, init) as any;
const STEP_MS = 30_000;

/** Chat 2 (2026-12-19): CMP-06 MFA re-setup, replay-safe login factor, atomic lockout, route MFA policy. */
describe.skipIf(!runDb)("CMP-06 MFA and lockout (27183)", () => {
  const oid = () => new mongoose.Types.ObjectId();
  const T = `t-cmp06-${oid()}`;

  beforeAll(async () => {
    await connectDB();
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString("hex");
  });
  afterAll(async () => {
    await User.deleteMany({ tenantId: T });
    await TenantSecuritySettings.deleteMany({ tenantId: T });
    await mongoose.disconnect();
  });

  async function mfaUser(extra: Record<string, unknown> = {}) {
    const secret = generateTotpSecret();
    const backup = "abcd-1234";
    const user = await User.create({
      tenantId: T, name: "MFA User", email: `mfa-${oid()}@test.in`, phone: "9999900002",
      password: await bcrypt.hash("CorrectPass#123", 6), role: "admin", status: "active",
      mfaEnabled: true, mfaSecretEncrypted: encryptVersioned(secret),
      mfaBackupCodeHashes: [await bcrypt.hash(backup, 6)], ...extra,
    });
    return { user, secret, backup };
  }

  it("setup and disable on an MFA-enabled account reject missing or replayed codes", async () => {
    const { user, secret } = await mfaUser();
    vi.mocked(auth).mockResolvedValue({ user: { id: String(user._id), tenantId: T, role: "admin", name: "A" } } as any);
    const post = (body: unknown) =>
      mfaPost(req("http://localhost/api/security/mfa", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({}) });

    expect((await post({ action: "setup" })).status).toBe(401);
    expect((await User.findById(user._id).lean())?.mfaEnabled).toBe(true);
    const currentCode = generateTotpCode(secret);
    expect((await post({ action: "setup", code: currentCode })).status).toBe(200);
    // Re-enable briefly via next step, then confirm replayed code cannot disable MFA.
    const nextCode = generateTotpCode(secret, Date.now() + STEP_MS);
    await User.updateOne({ _id: user._id }, { $set: { mfaEnabled: true, mfaSecretEncrypted: encryptVersioned(secret) } });
    expect((await post({ action: "disable", code: currentCode })).status).toBe(401);
    expect((await User.findById(user._id).lean())?.mfaEnabled).toBe(true);
    expect((await post({ action: "disable", code: nextCode })).status).toBe(200);
  });

  it("a TOTP step and a backup code each work once", async () => {
    const { user, secret, backup } = await mfaUser();
    const fresh = await User.findById(user._id).lean();
    const code = generateTotpCode(secret);
    const [a, b] = await Promise.all([consumeUserMfaCode(fresh as any, code), consumeUserMfaCode(fresh as any, code)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await consumeUserMfaCode(fresh as any, backup)).toBe(true);
    expect(await consumeUserMfaCode(fresh as any, backup)).toBe(false);
  });

  it("login: missing code asks without counting; a wrong code counts toward lockout; a right code passes", async () => {
    const { user, secret } = await mfaUser();
    const load = async () => (await User.findById(user._id).lean()) as any;
    await expect(
      verifyUserPasswordWithLockout(await load(), "CorrectPass#123", undefined, undefined, async () => "missing"),
    ).rejects.toMatchObject({ code: "MFA_REQUIRED" });
    expect((await load()).failedLoginCount).toBe(0);

    const u = await load();
    expect(await verifyUserPasswordWithLockout(u, "CorrectPass#123", undefined, undefined, () => consumeUserMfaCode(u, "000000"))).toBe(false);
    expect((await load()).failedLoginCount).toBe(1);

    const u2 = await load();
    const ok = await verifyUserPasswordWithLockout(u2, "CorrectPass#123", undefined, undefined, () =>
      consumeUserMfaCode(u2, generateTotpCode(secret, Date.now() + STEP_MS)),
    );
    expect(ok).toBe(true);
    expect((await load()).failedLoginCount).toBe(0);
  });

  it("parallel wrong passwords are counted atomically and lock at 10; an expired lock starts a fresh window", async () => {
    const { user } = await mfaUser({ mfaEnabled: false });
    const stale = (await User.findById(user._id).lean()) as any;
    await Promise.all(Array.from({ length: 10 }, () => verifyUserPasswordWithLockout(stale, "WrongPass!")));
    const locked = (await User.findById(user._id).lean()) as any;
    expect(locked.failedLoginCount).toBe(10);
    expect(new Date(locked.lockedUntil).getTime()).toBeGreaterThan(Date.now());

    await User.updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    expect(await verifyUserPasswordWithLockout((await User.findById(user._id).lean()) as any, "WrongPass!")).toBe(false);
    const after = (await User.findById(user._id).lean()) as any;
    expect(after.failedLoginCount).toBe(1);
    expect(after.lockedUntil).toBeNull();
  });

  it("withApiRoute applies the tenant MFA policy, except on /api/security", async () => {
    const plain = await User.create({
      tenantId: T, name: "No MFA", email: `nomfa-${oid()}@test.in`, phone: "9999900003",
      password: "Password123!", role: "admin", status: "active",
    });
    vi.mocked(auth).mockResolvedValue({ user: { id: String(plain._id), tenantId: T, role: "admin", name: "B" } } as any);
    const route = withApiRoute({}, async () => NextResponse.json({ ok: true }));
    const call = (url: string) => route(req(url) as any, { params: Promise.resolve({}) });

    expect((await call("http://localhost/api/finance/anything")).status).toBe(200); // default policy "optional"
    await TenantSecuritySettings.create({ tenantId: T, mfaPolicy: "all" });
    const blocked = await call("http://localhost/api/finance/anything");
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).code).toBe("MFA_REQUIRED");
    expect((await call("http://localhost/api/security/mfa")).status).toBe(200);
  });
});
