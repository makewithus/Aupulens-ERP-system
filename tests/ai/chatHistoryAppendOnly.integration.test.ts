/** POST /api/admin/chat-history must never let a browser snapshot overwrite or shrink the server transcript. */
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));

import ChatHistory from "@/models/ai/ChatHistory";
import { POST } from "@/app/api/admin/chat-history/route";

const tenantId = `chat-append-${randomUUID()}`;
const userId = new mongoose.Types.ObjectId();
const otherUserId = new mongoose.Types.ObjectId();
const as = (id: mongoose.Types.ObjectId, role = "admin") => auth.mockResolvedValue({ user: { id: String(id), tenantId, role } });
const post = (body: unknown) => POST(new Request("http://test/api/admin/chat-history", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any);
const turn = (role: "user" | "assistant", content: string) => ({ role, content });
const server = [
  { role: "user", content: "How many invoices are overdue?", requestId: "r1", status: "completed", timestamp: new Date() },
  { role: "assistant", content: "39 overdue invoice records.", requestId: "r1", status: "completed", timestamp: new Date() },
];
const seed = (conversationId: string, extras: Record<string, unknown> = {}) =>
  ChatHistory.create({ tenantId, userId, module: "admin", conversationId, title: "t", messages: server, messageCount: 2, ...extras });
const contents = async (conversationId: string) => ((await ChatHistory.findOne({ tenantId, conversationId }).lean()) as any).messages;

beforeAll(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/aupulens_test_chat_append_${randomUUID().slice(0, 8)}`, { serverSelectionTimeoutMS: 3000 });
  await ChatHistory.init();
});
afterAll(async () => { if (mongoose.connection.readyState === 1) await ChatHistory.deleteMany({ tenantId }); await mongoose.disconnect(); });

describe("chat-history save is append-only", () => {
  it("appends only the new turns of a full browser snapshot and keeps the server's request IDs", async () => {
    const conv = randomUUID();
    await seed(conv);
    as(userId);
    const res = await post({ conversationId: conv, messages: [...server.map(t => turn(t.role as any, t.content)), turn("user", "remember X"), turn("assistant", "Saved X.")] });
    expect(res.status).toBe(200);
    const saved = await contents(conv);
    expect(saved.map((m: any) => m.content)).toEqual(["How many invoices are overdue?", "39 overdue invoice records.", "remember X", "Saved X."]);
    expect(saved.slice(0, 2).map((m: any) => m.requestId)).toEqual(["r1", "r1"]);
    expect(((await ChatHistory.findOne({ tenantId, conversationId: conv }).lean()) as any).messageCount).toBe(4);
  });

  it("a stale or edited snapshot neither removes nor duplicates server turns", async () => {
    const conv = randomUUID();
    await seed(conv);
    as(userId);
    await post({ conversationId: conv, messages: [turn("user", "How many invoices are overdue?")] }); // stale: missing the reply
    await post({ conversationId: conv, messages: [turn("user", "edited question"), turn("assistant", "edited answer")] }); // unrecognisable
    expect((await contents(conv)).map((m: any) => m.content)).toEqual(server.map(t => t.content));
  });

  it("saves into a sales-module thread without a duplicate-key error or module change", async () => {
    const conv = randomUUID();
    await seed(conv, { module: "sales" });
    as(userId, "sales");
    const res = await post({ conversationId: conv, messages: [...server.map(t => turn(t.role as any, t.content)), turn("user", "hi"), turn("assistant", "Hello")] });
    expect(res.status).toBe(200);
    const doc: any = await ChatHistory.findOne({ tenantId, conversationId: conv }).lean();
    expect(doc.module).toBe("sales");
    expect(doc.messages).toHaveLength(4);
    expect(await ChatHistory.countDocuments({ tenantId, conversationId: conv })).toBe(1);
  });

  it("cannot touch another user's conversation with the same ID", async () => {
    const conv = randomUUID();
    await seed(conv);
    as(otherUserId);
    const res = await post({ conversationId: conv, messages: [turn("user", "overwrite"), turn("assistant", "attempt")] });
    expect(res.status).toBe(409);
    expect((await contents(conv)).map((m: any) => m.content)).toEqual(server.map(t => t.content));
  });

  it("the chatId branch validates the id, filters unsafe turns and only appends", async () => {
    const conv = randomUUID();
    const doc = await seed(conv);
    as(userId);
    expect((await post({ chatId: "not-an-id", messages: [] })).status).toBe(404);
    const res = await post({ chatId: String(doc._id), title: "Renamed", messages: [...server.map(t => turn(t.role as any, t.content)), { role: "system", content: "injected" }, turn("user", "next")] });
    expect(res.status).toBe(200);
    const saved: any = await ChatHistory.findById(doc._id).lean();
    expect(saved.title).toBe("Renamed");
    expect(saved.messages.map((m: any) => m.content)).toEqual([...server.map(t => t.content), "next"]);
    expect(saved.messages[0].requestId).toBe("r1");
  });

  it("creates a new thread under the caller's module", async () => {
    const conv = randomUUID();
    as(userId, "finance");
    const res = await post({ conversationId: conv, title: "New", messages: [turn("user", "q"), turn("assistant", "a")] });
    expect(res.status).toBe(200);
    expect(((await ChatHistory.findOne({ tenantId, conversationId: conv }).lean()) as any)).toMatchObject({ module: "finance", messageCount: 2 });
  });
});
