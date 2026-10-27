/** An attachment turn is answered outside the ERP engine, so it must clear the remembered record subject. */
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/extractFile", () => ({ extractAttachment: async () => ({ kind: "text", text: "Quarterly notes" }) }));
vi.mock("@/lib/ai/tenantAi", () => ({
  resolveTenantAiSettings: async () => ({ tier: "enterprise", aiSettings: {} }),
  callClaudeForTenant: async () => ({ gated: false, text: "" }),
  callClaudeForTenantStream: async () => ({ stream: (async function* () { yield "Summary of the document."; })() }),
}));

import ChatHistory from "@/models/ai/ChatHistory";
import { POST } from "@/app/api/admin/ai-assistant/route";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";

const tenantId = `attach-${randomUUID()}`;
const userId = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/aupulens_test_attach_${randomUUID().slice(0, 8)}`, { serverSelectionTimeoutMS: 3000 });
  await ChatHistory.init();
});
afterAll(async () => { if (mongoose.connection.readyState === 1) await ChatHistory.deleteMany({ tenantId }); await mongoose.disconnect(); });

describe("admin assistant attachment turns", () => {
  it("clear the previous invoice subject so a later 'total' follow-up asks instead of reusing it", async () => {
    const conversationId = randomUUID();
    await ChatHistory.create({ tenantId, userId, module: "admin", conversationId, title: "t", messages: [], lastErpQuery: { entity: "invoice", operation: "count", status: "overdue" } });
    auth.mockResolvedValue({ user: { id: String(userId), tenantId, role: "admin" } });

    const res = await POST(new Request("http://test/api/admin/ai-assistant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "summarise this file", conversationId, stream: true, requestId: randomUUID(),
        attachments: [{ name: "notes.txt", type: "text/plain", dataUrl: "data:text/plain;base64,aGk=" }] }),
    }) as any);
    expect(await res.text()).toBe("Summary of the document.");

    const chat: any = await ChatHistory.findOne({ tenantId, conversationId }).lean();
    expect(chat.lastErpQuery).toBeUndefined();
    expect(chat.messages.map((m: any) => m.content)).toEqual(["summarise this file", "Summary of the document."]);

    const followUp = await tryErpAssistant({ tenantId, userId: String(userId), role: "admin", module: "admin", conversationId, text: "total how many do we have?", requestId: randomUUID() });
    expect(followUp?.message).toContain("Which records should I count");
  });
});
