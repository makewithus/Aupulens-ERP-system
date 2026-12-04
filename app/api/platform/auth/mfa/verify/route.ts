import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import connectDB from "@/lib/db";
import AdminUser from "@/models/platform/AdminUser";
import {
  ADMIN_USER_STATUS,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
} from "@/lib/constants/statuses";
import {
  buildAdminSessionCookie,
  createAdminSession,
  verifyLoginChallenge,
} from "@/lib/platform/auth/adminSession";
import { generateBackupCodes, verifyTotpCodeDetailed } from "@/lib/platform/auth/totp";
import { decrypt } from "@/lib/crypto";
import { emitPlatformAuditEvent } from "@/lib/platform/audit/emit";
import { checkFailedLoginSpike } from "@/lib/platform/alerts/conditions";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

function clientIp(request: Request): string | undefined {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
}

export async function POST(request: Request) {
  await connectDB();
  const body = await request.json().catch(() => null);
  const challengeToken = typeof body?.challengeToken === "string" ? body.challengeToken : "";
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  const ip = clientIp(request);
  const userAgent = request.headers.get("user-agent") ?? undefined;

  if (!challengeToken || !code) {
    return NextResponse.json({ success: false, message: "Missing challenge or code." }, { status: 400 });
  }

  const setupChallenge = await verifyLoginChallenge(challengeToken, "mfa_setup");
  const loginChallenge = setupChallenge ? null : await verifyLoginChallenge(challengeToken, "mfa");
  const challenge = setupChallenge ?? loginChallenge;
  const isSetupConfirmation = Boolean(setupChallenge);

  if (!challenge) {
    return NextResponse.json({ success: false, message: "Invalid or expired challenge." }, { status: 401 });
  }

  const admin = await AdminUser.findById(challenge.adminUserId).lean();
  if (!admin) {
    return NextResponse.json({ success: false, message: "Admin account not found." }, { status: 404 });
  }
  if (admin.status !== ADMIN_USER_STATUS.ACTIVE) {
    return NextResponse.json({ success: false, message: "This admin account is not active." }, { status: 403 });
  }
  if (admin.lockedUntil && admin.lockedUntil.getTime() > Date.now()) {
    return NextResponse.json(
      { success: false, message: "Too many failed attempts. Try again later." },
      { status: 423 },
    );
  }
  if (challenge.jti && admin.consumedChallengeJtis?.some((c) => c.jti === challenge.jti)) {
    return NextResponse.json({ success: false, message: "Challenge already used — sign in again." }, { status: 401 });
  }
  if (isSetupConfirmation && admin.mfaEnabled) {
    return NextResponse.json({ success: false, message: "MFA is already enabled for this account." }, { status: 409 });
  }
  if (!isSetupConfirmation && !admin.mfaEnabled) {
    return NextResponse.json({ success: false, message: "MFA is not enabled for this account." }, { status: 409 });
  }
  if (!admin.mfaSecretEncrypted) {
    return NextResponse.json({ success: false, message: "No MFA secret on file — restart setup." }, { status: 409 });
  }

  const secret = decrypt(admin.mfaSecretEncrypted);
  const totpCheck = verifyTotpCodeDetailed(secret, code);
  const isTotpReplay =
    !isSetupConfirmation &&
    totpCheck.valid &&
    totpCheck.matchedStep !== undefined &&
    admin.lastTotpStepUsed !== undefined &&
    totpCheck.matchedStep <= admin.lastTotpStepUsed;

  let matched = totpCheck.valid && !isTotpReplay;
  const matchedStep = matched ? totpCheck.matchedStep : undefined;

  let consumedBackupCode = false;
  let matchedBackupHash: string | undefined;
  if (!matched && !isSetupConfirmation && admin.mfaBackupCodeHashes.length > 0) {
    const normalizedBackup = code.toLowerCase();
    for (const hash of admin.mfaBackupCodeHashes) {
      if (await bcrypt.compare(normalizedBackup, hash)) {
        matched = true;
        consumedBackupCode = true;
        matchedBackupHash = hash;
        break;
      }
    }
  }

  if (!matched) {
    const now = new Date();
    const expiredLock = Boolean(admin.lockedUntil && admin.lockedUntil.getTime() <= now.getTime());
    const updated = expiredLock
      ? await AdminUser.findOneAndUpdate(
          { _id: admin._id },
          { $set: { failedLoginCount: 1 }, $unset: { lockedUntil: "" } },
          { new: true },
        )
      : await AdminUser.findOneAndUpdate(
          { _id: admin._id },
          { $inc: { failedLoginCount: 1 } },
          { new: true },
        );
    const nextCount = updated?.failedLoginCount ?? admin.failedLoginCount + 1;
    if (nextCount >= MAX_FAILED_ATTEMPTS) {
      const lockUntil = new Date(now.getTime() + LOCKOUT_MINUTES * 60 * 1000);
      await AdminUser.updateOne({ _id: admin._id }, { $set: { lockedUntil: lockUntil } });
    }
    await Promise.all([
      checkFailedLoginSpike(admin.email, nextCount),
      emitPlatformAuditEvent({
        actor: { id: String(admin._id), role: admin.role },
        eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
        eventType: PLATFORM_EVENT_TYPE.MFA_CHALLENGE_FAILED,
        severity: PLATFORM_SEVERITY.SECURITY,
        ipAddress: ip,
        userAgent,
        metadata: isTotpReplay ? { reason: "totp_replay" } : undefined,
      }),
    ]);
    return NextResponse.json(
      { success: false, message: isTotpReplay ? "Code already used — wait for the next code." : "Incorrect code." },
      { status: 401 },
    );
  }

  let issuedBackupCodes: string[] | undefined;
  let hashedBackupCodes: string[] | undefined;
  if (isSetupConfirmation) {
    issuedBackupCodes = generateBackupCodes();
    hashedBackupCodes = await Promise.all(issuedBackupCodes.map((c) => bcrypt.hash(c, 10)));
  }

  const now = new Date();
  const claimFilter: Record<string, unknown> = {
    _id: admin._id,
    status: ADMIN_USER_STATUS.ACTIVE,
    mfaEnabled: isSetupConfirmation ? false : true,
  };
  if (challenge.jti) {
    claimFilter["consumedChallengeJtis.jti"] = { $ne: challenge.jti };
  }
  if (!isSetupConfirmation && matchedStep !== undefined) {
    claimFilter.$or = [
      { lastTotpStepUsed: { $exists: false } },
      { lastTotpStepUsed: null },
      { lastTotpStepUsed: { $lt: matchedStep } },
    ];
  }
  if (consumedBackupCode && matchedBackupHash) {
    claimFilter.mfaBackupCodeHashes = matchedBackupHash;
  }

  const claimUpdate: Record<string, unknown> = {
    $set: {
      failedLoginCount: 0,
      lastLoginAt: now,
      lastLoginIp: ip,
      ...(matchedStep !== undefined ? { lastTotpStepUsed: matchedStep } : {}),
      ...(isSetupConfirmation ? { mfaEnabled: true, mfaBackupCodeHashes: hashedBackupCodes } : {}),
    },
    $unset: { lockedUntil: "" },
  };
  if (consumedBackupCode && matchedBackupHash) {
    claimUpdate.$pull = { mfaBackupCodeHashes: matchedBackupHash };
  }
  if (challenge.jti) {
    claimUpdate.$push = {
      consumedChallengeJtis: {
        $each: [{ jti: challenge.jti, expiresAt: new Date(now.getTime() + 10 * 60_000) }],
        $slice: -20,
      },
    };
  }

  const claimedAdmin = await AdminUser.findOneAndUpdate(claimFilter, claimUpdate, { new: true });
  if (!claimedAdmin) {
    return NextResponse.json(
      { success: false, message: "Verification challenge is no longer valid — please sign in again." },
      { status: 401 },
    );
  }

  const [{ token, expiresAt }] = await Promise.all([
    createAdminSession(
      { id: String(admin._id), email: admin.email, name: admin.name, role: admin.role },
      { ip, userAgent },
    ),
    checkFailedLoginSpike(admin.email, 0),
    ...(isSetupConfirmation
      ? [
          emitPlatformAuditEvent({
            actor: { id: String(admin._id), role: admin.role },
            eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
            eventType: PLATFORM_EVENT_TYPE.MFA_ENROLLED,
            severity: PLATFORM_SEVERITY.INFO,
            ipAddress: ip,
            userAgent,
          }),
        ]
      : []),
    emitPlatformAuditEvent({
      actor: { id: String(admin._id), role: admin.role },
      eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
      eventType: PLATFORM_EVENT_TYPE.LOGIN_SUCCESS,
      severity: PLATFORM_SEVERITY.INFO,
      ipAddress: ip,
      userAgent,
      metadata: consumedBackupCode ? { usedBackupCode: true } : undefined,
    }),
  ]);

  const response = NextResponse.json({
    success: true,
    data: {
      admin: { id: String(admin._id), email: admin.email, name: admin.name, role: admin.role },
      ...(issuedBackupCodes ? { backupCodes: issuedBackupCodes } : {}),
    },
  });
  response.headers.set("Set-Cookie", buildAdminSessionCookie(token, expiresAt));
  return response;
}
