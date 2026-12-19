import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { encrypt, decrypt } from "@/lib/crypto";
import { validateAgentToolCall } from "@/lib/security/promptInjection";
import { sanitizeUploadFile } from "@/lib/security/tenantSecurity";
import { callTool, registerTool } from "@/lib/aiRuntime/tools/registry";
import { AI_AUTONOMY_LEVEL, AI_TOOL_SIDE_EFFECT } from "@/lib/constants/statuses";
import { financeRouteAccess } from "@/lib/middleware/financeAccess";

/** Chat 2 audit fixes (2026-12-19): CMP-07 key ring, AIG-08 allowlist, finance roles, uploads. */
describe("Chat 2 security fixes (unit)", () => {
  it("CMP-07: a raw padded base64 previous key (no id=) still decrypts old ciphertext", () => {
    const oldKey = crypto.randomBytes(32).toString("base64"); // 44 chars, ends with "="
    expect(oldKey.endsWith("=")).toBe(true);
    process.env.ENCRYPTION_KEY = oldKey;
    const legacy = encrypt("PAN-ABCDE1234F");

    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
    process.env.ENCRYPTION_KEY_PREVIOUS = oldKey;
    expect(decrypt(legacy)).toBe("PAN-ABCDE1234F");

    process.env.ENCRYPTION_KEY_PREVIOUS = `k0=${oldKey}`;
    expect(decrypt(legacy)).toBe("PAN-ABCDE1234F");
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
  });

  it("AIG-08: a registered agent without an allowlist cannot call any tool", async () => {
    const res = await validateAgentToolCall({ agentId: "tax-agent", toolName: "bank.match", tenantId: "t-chat2" });
    expect(res).toMatchObject({ allowed: false, code: "TOOL_NOT_ALLOWED" });
  });

  it("AIG-08: callTool refuses injected control keys and tools outside the calling agent's allowlist", async () => {
    registerTool({
      name: "chat2_echo",
      description: "test echo",
      sideEffect: AI_TOOL_SIDE_EFFECT.READ,
      reversible: true,
      maxAutonomyLevel: AI_AUTONOMY_LEVEL.OBSERVE,
      handler: async (args) => args,
    } as any);
    const ctx = { tenantId: "t-chat2", runId: "r1", requestedAutonomy: AI_AUTONOMY_LEVEL.OBSERVE };
    await expect(callTool("chat2_echo", { q: 1 }, ctx)).resolves.toMatchObject({ result: { q: 1 } });
    await expect(callTool("chat2_echo", { nested: { bypassGuard: true } }, ctx)).rejects.toThrow(/INJECTED_ARGUMENT_BLOCKED|bypassGuard/);
    await expect(callTool("chat2_echo", { q: 1 }, { ...ctx, agentId: "bank-matcher" })).rejects.toThrow(/TOOL_NOT_ALLOWED|allowlist/);
  });

  it("finance routes admit accountant and auditor; auditor stays read-only", () => {
    expect(financeRouteAccess("accountant", "POST")).toBe("allow");
    expect(financeRouteAccess("auditor", "GET")).toBe("allow");
    expect(financeRouteAccess("auditor", "POST")).toBe("read_only");
    expect(financeRouteAccess("sales", "GET")).toBe("deny");
    expect(financeRouteAccess("finance", "PATCH")).toBe("allow");
  });

  it("CMP-18: sanitizer accepts the import formats the upload routes take (tsv, docx) and rejects disguised executables", () => {
    expect(sanitizeUploadFile({ fileName: "leads.tsv", bytes: Buffer.from("a\tb\n") }).ext).toBe(".tsv");
    expect(sanitizeUploadFile({ fileName: "bill.docx", bytes: Buffer.from("PK\u0003\u0004") }).ext).toBe(".docx");
    expect(() => sanitizeUploadFile({ fileName: "tb.csv", bytes: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) })).toThrow(/Executable/);
  });
});
