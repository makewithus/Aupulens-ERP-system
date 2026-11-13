import { describe, it, expect, vi } from "vitest";
import { createSignupToken, hashSignupToken, consumeSignupToken, SIGNUP_TOKEN_TTL_MS } from "@/lib/auth/signupToken";
import User from "@/models/auth/User";

describe("C-24: Signup Token Logic & Cryptographic Properties", () => {
  it("generates a 64-hex-char (256-bit) token with SHA-256 hash", () => {
    const { token, tokenHash, expiry } = createSignupToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash).toBe(hashSignupToken(token));
    expect(token).not.toBe(tokenHash);

    const timeDiff = expiry.getTime() - Date.now();
    expect(timeDiff).toBeGreaterThanOrEqual(SIGNUP_TOKEN_TTL_MS - 2000);
    expect(timeDiff).toBeLessThanOrEqual(SIGNUP_TOKEN_TTL_MS + 2000);
  });

  it("produces distinct random tokens on consecutive calls (entropy check)", () => {
    const tokens = new Set();
    for (let i = 0; i < 50; i++) {
      tokens.add(createSignupToken().token);
    }
    expect(tokens.size).toBe(50);
  });

  it("consumeSignupToken rejects empty or invalid token before querying DB", async () => {
    const spy = vi.spyOn(User, "updateOne");
    expect(await consumeSignupToken("u1", "t1", "")).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("consumeSignupToken searches by hashed token and unsets atomically", async () => {
    const mockToken = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";
    const expectedHash = hashSignupToken(mockToken);

    const spy = vi.spyOn(User, "updateOne").mockResolvedValueOnce({ modifiedCount: 1 } as any);

    const success = await consumeSignupToken("user-123", "tenant-abc", mockToken);
    expect(success).toBe(true);

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "user-123",
        tenantId: "tenant-abc",
        tempToken: expectedHash,
        tempTokenExpiry: expect.any(Object),
      }),
      { $unset: { tempToken: 1, tempTokenExpiry: 1 } },
    );
    spy.mockRestore();
  });

  it("consumeSignupToken returns false if token already consumed or expired (modifiedCount === 0)", async () => {
    const spy = vi.spyOn(User, "updateOne").mockResolvedValueOnce({ modifiedCount: 0 } as any);
    const success = await consumeSignupToken("user-123", "tenant-abc", "stale-or-wrong-token");
    expect(success).toBe(false);
    spy.mockRestore();
  });
});

