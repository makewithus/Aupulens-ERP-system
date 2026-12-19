import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { generateBackupCodes, generateTotpSecret, totpOtpauthUrl, verifyTotpCodeDetailed } from "@/lib/platform/auth/totp";
import { decrypt, encryptVersioned } from "@/lib/crypto";
import { appendAudit } from "@/lib/audit/chain";
import { consumeUserMfaCode } from "@/lib/security/tenantSecurity";

/**
 * §69.2 CMP-03: Tenant user authenticator MFA enrollment, verification (replay-safe), and disable.
 */
export const GET = withApiRoute({}, async (_req, ctx) => {
  await connectDB();
  const user = await User.findOne({ _id: ctx.userId, tenantId: ctx.tenantId })
    .select("mfaEnabled mfaVerifiedAt email")
    .lean<{ mfaEnabled?: boolean; mfaVerifiedAt?: Date; email?: string } | null>();
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });
  return NextResponse.json({
    mfaEnabled: Boolean(user.mfaEnabled),
    mfaVerifiedAt: user.mfaVerifiedAt ?? null,
    email: user.email,
  });
});

export const POST = withApiRoute({}, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "");
  const user = await User.findOne({ _id: ctx.userId, tenantId: ctx.tenantId }).lean<{
    _id: unknown;
    email?: string;
    mfaEnabled?: boolean;
    mfaSecretEncrypted?: string;
    lastMfaStep?: number;
    mfaBackupCodeHashes?: string[];
  } | null>();
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });

  if (action === "setup") {
    // CMP-06: re-enrolling replaces the secret, so an enabled user proves the current factor first.
    if (user.mfaEnabled && !(await consumeUserMfaCode({ ...user, tenantId: ctx.tenantId }, String(body?.code ?? "")))) {
      return NextResponse.json(
        { error: "Current authenticator or backup code required to reset MFA.", code: "INVALID_MFA_CODE" },
        { status: 401 },
      );
    }
    const secret = generateTotpSecret();
    const secretEnc = encryptVersioned(secret);
    await User.updateOne(
      { _id: ctx.userId, tenantId: ctx.tenantId },
      { $set: { mfaSecretEncrypted: secretEnc, mfaEnabled: false } },
    );
    return NextResponse.json({
      otpauthUrl: totpOtpauthUrl(secret, user.email || ctx.userId),
      secretPreview: `${secret.slice(0, 4)}****${secret.slice(-4)}`,
      secret,
    });
  }

  if (action === "verify") {
    const code = String(body?.code ?? "").trim();
    if (!code) return NextResponse.json({ error: "Verification code is required." }, { status: 400 });
    if (!user.mfaSecretEncrypted) {
      return NextResponse.json({ error: "Run MFA setup first.", code: "MFA_NOT_INITIALIZED" }, { status: 409 });
    }
    const secret = decrypt(user.mfaSecretEncrypted);
    const check = verifyTotpCodeDetailed(secret, code);
    const isReplay =
      check.valid &&
      check.matchedStep !== undefined &&
      user.lastMfaStep !== undefined &&
      check.matchedStep <= user.lastMfaStep;

    let backupMatchedHash: string | null = null;
    if ((!check.valid || isReplay) && Array.isArray(user.mfaBackupCodeHashes) && user.mfaBackupCodeHashes.length > 0) {
      for (const h of user.mfaBackupCodeHashes) {
        if (await bcrypt.compare(code.toLowerCase(), h)) {
          backupMatchedHash = h;
          break;
        }
      }
    }

    if (!((check.valid && !isReplay) || backupMatchedHash)) {
      return NextResponse.json({ error: "Invalid or replayed authenticator code.", code: "INVALID_MFA_CODE" }, { status: 401 });
    }

    let backupCodesPlain: string[] | undefined;
    const updateOps: Record<string, unknown> = {
      $set: {
        mfaEnabled: true,
        mfaVerifiedAt: new Date(),
        ...(check.matchedStep !== undefined && !isReplay ? { lastMfaStep: check.matchedStep } : {}),
      },
    };
    if (!user.mfaEnabled && !user.mfaBackupCodeHashes?.length) {
      backupCodesPlain = generateBackupCodes(6);
      const hashes = await Promise.all(backupCodesPlain.map((c) => bcrypt.hash(c, 8)));
      (updateOps.$set as Record<string, unknown>).mfaBackupCodeHashes = hashes;
    }
    if (backupMatchedHash) {
      updateOps.$pull = { mfaBackupCodeHashes: backupMatchedHash };
    }
    await User.updateOne({ _id: ctx.userId, tenantId: ctx.tenantId }, updateOps);

    await appendAudit({
      tenantId: ctx.tenantId,
      objectType: "user_mfa",
      objectId: user._id,
      action: user.mfaEnabled ? "verify" : "enable",
      actor: { kind: "user", id: ctx.userId, name: ctx.userName },
      requestId: ctx.requestId || crypto.randomUUID(),
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    return NextResponse.json({
      mfaEnabled: true,
      ...(backupCodesPlain ? { backupCodes: backupCodesPlain } : {}),
    });
  }

  if (action === "disable") {
    const code = String(body?.code ?? "").trim();
    if (!user.mfaEnabled || !user.mfaSecretEncrypted) {
      return NextResponse.json({ mfaEnabled: false });
    }
    const secret = decrypt(user.mfaSecretEncrypted);
    const check = verifyTotpCodeDetailed(secret, code);
    if (!check.valid) {
      return NextResponse.json({ error: "Current authenticator code required to disable MFA.", code: "INVALID_MFA_CODE" }, { status: 401 });
    }
    await User.updateOne(
      { _id: ctx.userId, tenantId: ctx.tenantId },
      { $set: { mfaEnabled: false, mfaSecretEncrypted: undefined, mfaBackupCodeHashes: [] } },
    );
    await appendAudit({
      tenantId: ctx.tenantId,
      objectType: "user_mfa",
      objectId: user._id,
      action: "disable",
      actor: { kind: "user", id: ctx.userId, name: ctx.userName },
    });
    return NextResponse.json({ mfaEnabled: false });
  }

  return NextResponse.json({ error: "Unsupported MFA action." }, { status: 400 });
});

