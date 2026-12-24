/**
 * COA-20 (§67.11.7b) through the real route on the real India starting chart. The model is a registered fake provider.
 * Real disposable MongoDB (replica set); skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

const USER = new mongoose.Types.ObjectId().toString();
const who = vi.hoisted(() => ({ user: null as null | Record<string, unknown> }));
vi.mock("@/auth", () => ({ auth: async () => (who.user ? { user: who.user } : null) }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import ModelRoute from "@/models/ai/ModelRoute";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { registerLlmProvider, type LlmRequest } from "@/lib/llm";
import { POST } from "@/app/api/accounting/accounts/suggest/route";
import { POST as createAccount } from "@/app/api/accounting/accounts/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const [T, OTHER] = ["tenant-coa20", "tenant-coa20-other"];
const as = (tenantId: string, role = "finance") => { who.user = { id: USER, tenantId, role, name: "Asha", email: "a@test.local" }; };
const call = async (handler: typeof POST | typeof createAccount, body: unknown) => {
  const res = await handler(makeRequest("http://localhost/api/accounting/accounts/suggest", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};
const suggest = (name: unknown) => call(POST, { name });

describe.skipIf(!run)("COA-20 account suggestion", () => {
  const asked: LlmRequest[] = [];
  let answer: () => unknown = () => { throw new Error("AI is off"); };

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    for (const tenantId of [T, OTHER]) await applyStartingChart({ tenantId, rows: inStartingChart(), createdBy: USER });
    // Replaces the real adapter in this process: India residency allows only this provider id, and no vendor can be called.
    registerLlmProvider({
      id: "azure-openai",
      capabilities: { strictTools: true, files: false, images: false, promptCache: false, batch: false },
      run: async (req) => { asked.push(req); return { output: answer(), toolCalls: [], usage: { input: 1, cachedInput: 0, output: 1 }, provider: "azure-openai", model: "fake" }; },
      embed: async () => { throw new Error("unused"); },
    });
    await ModelRoute.create({ tenantId: "*", tier: "fast", provider: "azure-openai", model: "fake", region: "southindia", fallback: [], evalScores: {}, version: 1 });
  }, 120_000);
  beforeEach(() => { as(T); asked.length = 0; answer = () => { throw new Error("AI is off"); }; });
  afterAll(async () => { await mongoose.connection.dropDatabase(); });

  it("offers the existing account first and a new class second, without the model", async () => {
    const { status, json } = await suggest("Internet charges");
    expect(status).toBe(200);
    expect(json).toMatchObject({ existingAccount: { code: "611010", name: "Telephone and internet" }, accountClass: "other_expense", accountCode: "611320" });
    expect(json.question).toBeUndefined();
    const own = await Account.findById(json.existingAccountId).lean();
    expect(own?.tenantId).toBe(T);
    expect(await suggest("Delivery van").then((r) => r.json)).toMatchObject({ accountClass: "ppe", accountCode: "120230" });
    expect((await suggest("HDFC current account")).json).toMatchObject({ accountClass: "bank" });
    expect(asked).toHaveLength(0);
  });

  it("asks one question and picks no class for a name with two meanings or a business name", async () => {
    for (const name of ["Interest", "Security deposit"]) {
      const { json } = await suggest(name);
      expect(json.confidence).toBeLessThan(0.8);
      expect(json.question, name).toMatch(/\?$/);
      expect(json.accountClass).toBeUndefined();
      expect(json.options).toHaveLength(2);
    }
    expect((await suggest("Security deposit")).json.options[0]).toMatchObject({ accountClass: "deposit", existingAccount: { code: "122110" } });
    const party = (await suggest("Sharma Traders Pvt Ltd")).json;
    expect(party.party).toEqual({ links: [] }); // finance cannot open either page
    as(T, "admin");
    expect((await suggest("Sharma Traders Pvt Ltd")).json.party.links.map((l: { href: string }) => l.href)).toEqual(["/sales/customers", "/admin/vendors"]);
    expect(party.accountClass).toBeUndefined();
    expect(asked).toHaveLength(0);
  });

  it("uses the model last, only at 0.8 or above, and only for a class it may choose", async () => {
    answer = () => ({ accountClass: "other_expense", confidence: 0.92, reason: "A running cost." });
    expect((await suggest("Zorbix quarterly")).json).toMatchObject({ accountClass: "other_expense", confidence: 0.92 });
    expect(asked).toHaveLength(1);

    answer = () => ({ accountClass: "other_expense", confidence: 0.79, reason: "Maybe." });
    const unsure = (await suggest("Zorbix quarterly")).json;
    expect(unsure.accountClass).toBeUndefined();
    expect(unsure.question).toMatch(/\?$/);

    for (const bad of [{ accountClass: "suspense", confidence: 0.99, reason: "" }, { accountClass: "made_up", confidence: 0.99, reason: "" }, { accountClass: "revenue", confidence: 7, reason: "" }, null]) {
      answer = () => bad;
      const { status, json } = await suggest("Zorbix quarterly");
      expect(status).toBe(200);
      expect(json.accountClass, JSON.stringify(bad)).toBeUndefined();
      expect(json.question).toBeTruthy();
    }
    answer = () => { throw new Error("AI is off"); };
    const off = await suggest("Zorbix quarterly");
    expect(off.status).toBe(200);
    expect(off.json.question).toBeTruthy();
  });

  it("saves nothing, then remembers the person's own choice for that company only", async () => {
    const before = JSON.stringify(await Account.find({}).sort({ _id: 1 }).lean());
    const first = (await suggest("Courier bags")).json;
    expect(first.accountClass).toBe("other_expense");
    expect(JSON.stringify(await Account.find({}).sort({ _id: 1 }).lean())).toBe(before);

    // The person corrects it. The pop-up sends the class with no account_type.
    const code = (await suggest("Purchases")).json.accountCode;
    const made = await call(createAccount, { name: "Courier bags", code, accountClass: "material_cost" });
    expect(made.status).toBe(201);
    expect(made.json.account).toMatchObject({ accountClass: "material_cost", internal_group: "expense" });
    expect((await suggest("Courier bag")).json).toMatchObject({ existingAccountId: String(made.json.account._id), accountClass: "material_cost" });
    as(OTHER);
    const other = (await suggest("Courier bag")).json;
    expect(other.accountClass).toBe("other_expense");
    expect(other.existingAccountId).not.toBe(String(made.json.account._id));
  });

  it("refuses no session, a role that cannot add accounts, and bad names", async () => {
    who.user = null;
    expect((await suggest("Rent")).status).toBe(401);
    as(T, "hr");
    expect((await suggest("Rent")).status).toBe(403);
    as(T, "sales");
    expect((await suggest("Rent")).status).toBe(200);
    for (const bad of [undefined, "  ", 5, "x".repeat(121)]) expect((await suggest(bad)).status).toBe(400);
  });
});
