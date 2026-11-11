// C-24: one-time auto-login token issued at signup. Only its SHA-256 hash is stored (in User.tempToken);
// the raw token goes to the client once and is consumed atomically on first use.
import { createHash, randomBytes } from "crypto";
import type { Types } from "mongoose";
import User from "@/models/auth/User";

export const SIGNUP_TOKEN_TTL_MS = 5 * 60 * 1000;

export function hashSignupToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createSignupToken(): { token: string; tokenHash: string; expiry: Date } {
  const token = randomBytes(32).toString("hex");
  return { token, tokenHash: hashSignupToken(token), expiry: new Date(Date.now() + SIGNUP_TOKEN_TTL_MS) };
}

/** Clears the token only if it matches and is unexpired; of concurrent callers, at most one gets true. */
export async function consumeSignupToken(userId: string | Types.ObjectId, tenantId: string, token: string): Promise<boolean> {
  if (!token) return false;
  const result = await User.updateOne(
    { _id: userId, tenantId, tempToken: hashSignupToken(token), tempTokenExpiry: { $gt: new Date() } },
    { $unset: { tempToken: 1, tempTokenExpiry: 1 } },
  );
  return result.modifiedCount === 1;
}
