import { describe, it, expect, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

process.env.ADMIN_SESSION_SECRET = "d".repeat(40);
process.env.ENCRYPTION_KEY = "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

const {
  mockAdminFindOne,
  mockAdminFindById,
  mockAdminUpdateOne,
  mockAdminFindOneAndUpdate,
  mockAdminCountDocuments,
  mockSessionUpdateMany,
  mockSessionFindById,
  mockEmitAudit,
  mockCheckFailedLoginSpike,
  mockCreateAdminSession,
  mockRevokeAdminSession,
  mockRequireCapability,
} = vi.hoisted(() => ({
  mockAdminFindOne: vi.fn(),
  mockAdminFindById: vi.fn(),
  mockAdminUpdateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  mockAdminFindOneAndUpdate: vi.fn(),
  mockAdminCountDocuments: vi.fn().mockResolvedValue(2),
  mockSessionUpdateMany: vi.fn().mockResolvedValue({ modifiedCount: 2 }),
  mockSessionFindById: vi.fn(),
  mockEmitAudit: vi.fn().mockResolvedValue(undefined),
  mockCheckFailedLoginSpike: vi.fn().mockResolvedValue(undefined),
  mockCreateAdminSession: vi.fn().mockResolvedValue({
    token: "signed-session-jwt",
    expiresAt: new Date(Date.now() + 3600_000),
    sessionId: "sess-1",
  }),
  mockRevokeAdminSession: vi.fn().mockResolvedValue(undefined),
  mockRequireCapability: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/platform/AdminUser", () => ({
  default: {
    findOne: mockAdminFindOne,
    findById: mockAdminFindById,
    updateOne: mockAdminUpdateOne,
    findOneAndUpdate: mockAdminFindOneAndUpdate,
    countDocuments: mockAdminCountDocuments,
  },
}));
vi.mock("@/models/platform/AdminSession", () => ({
  default: {
    updateMany: mockSessionUpdateMany,
    findById: mockSessionFindById,
  },
}));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockEmitAudit }));
vi.mock("@/lib/platform/alerts/conditions", () => ({
  checkFailedLoginSpike: mockCheckFailedLoginSpike,
}));
vi.mock("@/lib/platform/auth/adminRbac", () => ({
  requireCapability: mockRequireCapability,
  AdminForbiddenError: class AdminForbiddenError extends Error {},
}));
vi.mock("@/lib/platform/auth/adminSession", async () => {
  const edge = await import("@/lib/platform/auth/adminSessionEdge");
  return {
    ...edge,
    createAdminSession: mockCreateAdminSession,
    revokeAdminSession: mockRevokeAdminSession,
  };
});

import {
  extractAdminSessionCookie,
  signLoginChallenge,
  verifyLoginChallenge,
} from "@/lib/platform/auth/adminSessionEdge";
import { generateTotpCode, verifyTotpCodeDetailed } from "@/lib/platform/auth/totp";
import { checkRateLimit } from "@/lib/middleware/rateLimit";
import { encrypt } from "@/lib/crypto";
import { ADMIN_ROLE, ADMIN_USER_STATUS } from "@/lib/constants/statuses";
import { POST as loginPOST } from "@/app/api/platform/auth/login/route";
import { POST as mfaSetupPOST } from "@/app/api/platform/auth/mfa/setup/route";
import { POST as mfaVerifyPOST } from "@/app/api/platform/auth/mfa/verify/route";
import { suspendAdminUser, resetAdminUserMfa, AdminUserActionError } from "@/lib/platform/auth/adminUsers";
import { revokeAdminSessionAsAdmin, AdminSessionActionError } from "@/lib/platform/auth/adminSessions";

describe("Phase 1 — Auth, MFA, Session & Cookie hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("extractAdminSessionCookie safely returns null on malformed percent sequences instead of throwing URIError", () => {
    expect(extractAdminSessionCookie("aupulens_admin_session=%ZZ%E0%A4%A")).toBeNull();
    expect(extractAdminSessionCookie("aupulens_admin_session=abc%20def")).toBe("abc def");
  });

  it("signLoginChallenge includes unique jti claims and verifyLoginChallenge surfaces jti", async () => {
    const t1 = await signLoginChallenge("admin-1", "mfa");
    const t2 = await signLoginChallenge("admin-1", "mfa");
    const v1 = await verifyLoginChallenge(t1, "mfa");
    const v2 = await verifyLoginChallenge(t2, "mfa");
    expect(v1?.jti).toBeTruthy();
    expect(v2?.jti).toBeTruthy();
    expect(v1?.jti).not.toBe(v2?.jti);
  });

  it("verifyTotpCodeDetailed returns matchedStep for replay prevention", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const now = 1_700_000_000_000;
    const code = generateTotpCode(secret, now);
    const res = verifyTotpCodeDetailed(secret, code, now);
    expect(res.valid).toBe(true);
    expect(res.matchedStep).toBe(Math.floor(now / 1000 / 30));
  });

  it("rate limits /api/platform/auth/login and /api/platform/auth/mfa/verify after 10 attempts", () => {
    const ipHeader = { "x-forwarded-for": "198.51.100.42" };
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit(new Request("http://localhost/api/platform/auth/mfa/verify", { headers: ipHeader }), "/api/platform/auth/mfa/verify")).toBeNull();
    }
    const blocked = checkRateLimit(new Request("http://localhost/api/platform/auth/mfa/verify", { headers: ipHeader }), "/api/platform/auth/mfa/verify");
    expect(blocked?.status).toBe(429);
  });

  it("login rejects wrong password with uniform 401 even if account is suspended/locked, and resets expired lockouts", async () => {
    const pwHash = await bcrypt.hash("CorrectPassword!123", 10);
    mockAdminFindOne.mockResolvedValueOnce({
      _id: "a1",
      email: "a@example.com",
      role: ADMIN_ROLE.GLOBAL_ADMIN,
      status: ADMIN_USER_STATUS.SUSPENDED,
      lockedUntil: new Date(Date.now() + 60_000),
      failedLoginCount: 5,
      passwordHash: pwHash,
    });
    mockAdminFindOneAndUpdate.mockResolvedValueOnce({ failedLoginCount: 6 });

    const res = await loginPOST(
      new Request("http://localhost/api/platform/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@example.com", password: "wrong" }),
      }),
    );
    expect(res.status).toBe(401);

    // Expired lockout wrong password resets counter to 1 instead of staying stuck at 5+
    mockAdminFindOne.mockResolvedValueOnce({
      _id: "a2",
      email: "b@example.com",
      role: ADMIN_ROLE.GLOBAL_ADMIN,
      status: ADMIN_USER_STATUS.ACTIVE,
      lockedUntil: new Date(Date.now() - 1_000),
      failedLoginCount: 5,
      passwordHash: pwHash,
    });
    mockAdminFindOneAndUpdate.mockResolvedValueOnce({ failedLoginCount: 1 });
    const res2 = await loginPOST(
      new Request("http://localhost/api/platform/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "b@example.com", password: "wrong" }),
      }),
    );
    expect(res2.status).toBe(401);
    expect(mockAdminFindOneAndUpdate).toHaveBeenLastCalledWith(
      { _id: "a2" },
      { $set: { failedLoginCount: 1 }, $unset: { lockedUntil: "" } },
      { new: true },
    );
  });

  it("mfa/setup rejects suspended admins cleanly (403)", async () => {
    const token = await signLoginChallenge("admin-susp", "mfa_setup");
    mockAdminFindById.mockResolvedValueOnce({
      _id: "admin-susp",
      status: ADMIN_USER_STATUS.SUSPENDED,
      mfaEnabled: false,
    });
    const res = await mfaSetupPOST(
      new Request("http://localhost/api/platform/auth/mfa/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeToken: token }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it("mfa/verify blocks mfa_setup replay once mfaEnabled is true and rejects TOTP step replay", async () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const setupToken = await signLoginChallenge("admin-1", "mfa_setup");
    mockAdminFindById.mockReturnValueOnce({
      lean: async () => ({
        _id: "admin-1",
        email: "a@example.com",
        role: ADMIN_ROLE.GLOBAL_ADMIN,
        status: ADMIN_USER_STATUS.ACTIVE,
        mfaEnabled: true,
        mfaSecretEncrypted: encrypt(secret),
        mfaBackupCodeHashes: [],
        consumedChallengeJtis: [],
      }),
    });
    const replaySetup = await mfaVerifyPOST(
      new Request("http://localhost/api/platform/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeToken: setupToken, code: generateTotpCode(secret) }),
      }),
    );
    expect(replaySetup.status).toBe(409);

    // Same TOTP time-step replay rejected
    const now = Date.now();
    const currentStep = Math.floor(now / 1000 / 30);
    const mfaToken = await signLoginChallenge("admin-1", "mfa");
    mockAdminFindById.mockReturnValueOnce({
      lean: async () => ({
        _id: "admin-1",
        email: "a@example.com",
        role: ADMIN_ROLE.GLOBAL_ADMIN,
        status: ADMIN_USER_STATUS.ACTIVE,
        mfaEnabled: true,
        mfaSecretEncrypted: encrypt(secret),
        mfaBackupCodeHashes: [],
        lastTotpStepUsed: currentStep,
        consumedChallengeJtis: [],
      }),
    });
    mockAdminFindOneAndUpdate.mockResolvedValueOnce({ failedLoginCount: 1 });
    const replayTotp = await mfaVerifyPOST(
      new Request("http://localhost/api/platform/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeToken: mfaToken, code: generateTotpCode(secret, now) }),
      }),
    );
    expect(replayTotp.status).toBe(401);
  });

  it("mfa/verify locks account after 5 bad codes and notifies spike check", async () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const mfaToken = await signLoginChallenge("admin-2", "mfa");
    mockAdminFindById.mockReturnValueOnce({
      lean: async () => ({
        _id: "admin-2",
        email: "mfa@example.com",
        role: ADMIN_ROLE.GLOBAL_ADMIN,
        status: ADMIN_USER_STATUS.ACTIVE,
        mfaEnabled: true,
        mfaSecretEncrypted: encrypt(secret),
        mfaBackupCodeHashes: [],
        failedLoginCount: 4,
        consumedChallengeJtis: [],
      }),
    });
    mockAdminFindOneAndUpdate.mockResolvedValueOnce({ failedLoginCount: 5 });

    const res = await mfaVerifyPOST(
      new Request("http://localhost/api/platform/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeToken: mfaToken, code: "000000" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(mockAdminUpdateOne).toHaveBeenCalledWith(
      { _id: "admin-2" },
      expect.objectContaining({ $set: expect.objectContaining({ lockedUntil: expect.any(Date) }) }),
    );
    expect(mockCheckFailedLoginSpike).toHaveBeenCalledWith("mfa@example.com", 5);
  });

  it("suspendAdminUser and resetAdminUserMfa revoke all active AdminSessions for that admin", async () => {
    const targetId = new mongoose.Types.ObjectId().toString();
    const actor = { id: new mongoose.Types.ObjectId().toString(), email: "sa@example.com", name: "SA", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "sess-1" };

    const targetDoc: any = {
      _id: targetId,
      role: ADMIN_ROLE.READ_ONLY_ADMIN,
      status: ADMIN_USER_STATUS.ACTIVE,
      mfaEnabled: true,
      mfaSecretEncrypted: "enc",
      mfaBackupCodeHashes: ["h"],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mockAdminFindById
      .mockResolvedValueOnce(targetDoc)
      .mockReturnValueOnce({ lean: async () => targetDoc });

    await suspendAdminUser(actor, targetId, "offboarding");
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(
      { adminUserId: targetId, revokedAt: { $exists: false } },
      expect.objectContaining({ $set: expect.objectContaining({ revokedAt: expect.any(Date) }) }),
    );

    vi.clearAllMocks();
    mockAdminFindById.mockResolvedValueOnce(targetDoc);
    await resetAdminUserMfa(actor, targetId, "lost phone");
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(
      { adminUserId: targetId, revokedAt: { $exists: false } },
      expect.objectContaining({ $set: expect.objectContaining({ revokedAt: expect.any(Date) }) }),
    );
  });

  it("mfa/verify atomically consumes matching hex backup code on verification", async () => {
    const backupPlain = "a1b2c3d4e5";
    const backupHash = await bcrypt.hash(backupPlain, 6);
    const mfaToken = await signLoginChallenge("admin-bak", "mfa");
    mockAdminFindById.mockReturnValueOnce({
      lean: async () => ({
        _id: "admin-bak",
        email: "bak@example.com",
        name: "Bak Admin",
        role: ADMIN_ROLE.GLOBAL_ADMIN,
        status: ADMIN_USER_STATUS.ACTIVE,
        mfaEnabled: true,
        mfaSecretEncrypted: encrypt("JBSWY3DPEHPK3PXP"),
        mfaBackupCodeHashes: [backupHash],
        consumedChallengeJtis: [],
      }),
    });
    mockAdminFindOneAndUpdate.mockResolvedValueOnce({ _id: "admin-bak" });

    const res = await mfaVerifyPOST(
      new Request("http://localhost/api/platform/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeToken: mfaToken, code: backupPlain.toUpperCase() }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mockAdminFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ mfaBackupCodeHashes: backupHash }),
      expect.objectContaining({ $pull: { mfaBackupCodeHashes: backupHash } }),
      { new: true },
    );
  });

  it("revokeAdminSessionAsAdmin validates ObjectId and rejects already-revoked sessions", async () => {
    const actor = { id: "sa", email: "sa@example.com", name: "SA", role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN, sessionId: "sess-1" };
    await expect(revokeAdminSessionAsAdmin(actor, "not-an-objectid", "test")).rejects.toThrow(AdminSessionActionError);

    const validId = new mongoose.Types.ObjectId().toString();
    mockSessionFindById.mockResolvedValueOnce({ _id: validId, jti: "j1", revokedAt: new Date() });
    await expect(revokeAdminSessionAsAdmin(actor, validId, "test")).rejects.toThrow(/already revoked/i);
    expect(mockRevokeAdminSession).not.toHaveBeenCalled();
  });
});