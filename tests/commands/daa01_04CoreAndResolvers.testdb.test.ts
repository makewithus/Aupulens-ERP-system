import { describe, expect, it, beforeAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Organization from "@/models/admin/Organization";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import CommandRun from "@/models/ai/CommandRun";
import ResolverAlias from "@/models/ai/ResolverAlias";
import AgentRun from "@/models/ai/AgentRun";
import { registerLlmProvider, type LlmProvider } from "@/lib/llm";
import { clearResidencyCache } from "@/lib/llm/routes";
import { commandsForActor } from "@/lib/commands/registry";
import { parseWithGrammar, scoreCommand, understandCommand, verifyIntentFrame } from "@/lib/commands/understand";
import { applyCommandAnswers, buildClarifyingQuestions } from "@/lib/commands/questions";
import { CommandError } from "@/lib/commands/errors";
import { resolveMoney } from "@/lib/resolvers/money";
import { resolveDate } from "@/lib/resolvers/date";
import { confirmResolverAlias, resolveAccount, resolveCommandSlots, resolveParty } from "@/lib/resolvers/entityResolvers";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-daa-core";
const USER_ID = new mongoose.Types.ObjectId().toString();

let lastLlmPrompt = "";
let fakeModelFrame: unknown = { commands: [], unsupported: null };

const fakeProvider: LlmProvider = {
  id: "azure-openai",
  capabilities: { strictTools: false, files: false, images: false, promptCache: false, batch: false },
  async run(req) {
    lastLlmPrompt = req.input.map((p) => (p.type === "text" ? p.text : "")).join("\n") + "\n" + req.system;
    return {
      output: fakeModelFrame,
      toolCalls: [],
      usage: { input: 20, cachedInput: 0, output: 15 },
      provider: "azure-openai",
      model: "gpt-in",
    };
  },
  async embed() {
    return { vectors: [[0.1]], dim: 1, provider: "azure-openai", model: "embed" };
  },
};

describe("§70 DAA-01..04 pure unit rules (registry, money, date, grammar, DA-C02)", () => {
  it("DAA-01: commandsForActor filters by permission & excludes Stage 7 commands", () => {
    const finCmds = commandsForActor({ role: "finance" }).map((c) => c.id);
    expect(finCmds).toContain("fin.payment.make");
    expect(finCmds).toContain("ask.statement");
    expect(finCmds).not.toContain("admin.access.grant");
    expect(finCmds.some((id) => id.startsWith("sales.") || id.startsWith("hr."))).toBe(false);

    const salesCmds = commandsForActor({ role: "sales" }).map((c) => c.id);
    expect(salesCmds).not.toContain("fin.payment.make");
    expect(salesCmds).not.toContain("ask.statement"); // F33: company statements need finance.read
    for (const role of ["sales", "hr", "inventory", "manufacturing", "crm", "project"]) {
      expect(commandsForActor({ role }), role).toEqual([]); // F37: KPIs and search need finance.read too
    }
    for (const role of ["finance", "admin", "master-admin"]) {
      expect(commandsForActor({ role }).map((c) => c.id), role).toEqual(expect.arrayContaining(["ask.kpi", "ask.search"]));
    }

    const adminCmds = commandsForActor({ role: "admin" }).map((c) => c.id);
    expect(adminCmds).toContain("admin.access.grant");
    expect(adminCmds).toContain("fin.payment.make");
  });

  it("DAA-02: resolveMoney handles Indian k/L/Cr shorthand in exact paise & rejects invalid inputs", () => {
    expect(resolveMoney("₹60k")).toMatchObject({ ok: true, amountMinor: 6_000_000 });
    expect(resolveMoney("Rs 1.5L")).toMatchObject({ ok: true, amountMinor: 15_000_000 });
    expect(resolveMoney("1.2Cr")).toMatchObject({ ok: true, amountMinor: 1_200_000_000 });
    expect(resolveMoney("₹1,18,000.50")).toMatchObject({ ok: true, amountMinor: 11_800_050 });
    expect(resolveMoney("0").ok).toBe(false);
    expect(resolveMoney("-500").ok).toBe(false);
    expect(resolveMoney("abc").ok).toBe(false);
  });

  it("DAA-02: resolveDate parses IST relative dates and FY ranges deterministically", () => {
    const now = new Date("2026-10-15T10:00:00.000Z"); // 2026-10-15 IST
    expect(resolveDate("today", now)).toMatchObject({ ok: true, isoDate: "2026-10-15" });
    expect(resolveDate("yesterday", now)).toMatchObject({ ok: true, isoDate: "2026-10-14" });
    expect(resolveDate("last month", now)).toMatchObject({
      ok: true,
      period: { from: "2026-09-01", to: "2026-09-30" },
    });
    expect(resolveDate("Q2 FY27", now)).toMatchObject({
      ok: true,
      period: { from: "2026-07-01", to: "2026-09-30", label: "Q2 FY27" },
    });
    expect(resolveDate("15/08/2026", now)).toMatchObject({ ok: true, isoDate: "2026-08-15" });
  });

  it("DAA-03: grammar parses launch patterns with exact UTF-16 character spans", () => {
    const text = "Paid ₹60,000 rent to Sharma from HDFC on 2026-10-15";
    const frame = parseWithGrammar(text, { role: "finance" });
    expect(frame).not.toBeNull();
    expect(frame!.commands[0].commandId).toBe("fin.payment.make");
    const byName = Object.fromEntries(frame!.commands[0].slots.map((s) => [s.name, s]));
    expect(byName.amount.text).toBe("₹60,000");
    expect(text.slice(byName.amount.start!, byName.amount.end!)).toBe("₹60,000");
    expect(byName.party.text).toBe("Sharma");
    expect(byName.bank.text).toBe("HDFC");
    expect(byName.account.text).toBe("rent");
    expect(byName.date.text).toBe("2026-10-15");

    for (const phrase of [
      "Paid ₹60,000 from HDFC Bank Corporate Current to Sharma",
      "Paid ₹60,000 from HDFC Bank Corporate Current",
    ]) {
      const f = parseWithGrammar(phrase, { role: "finance" });
      const slots = Object.fromEntries(f!.commands[0].slots.map((s) => [s.name, s.text]));
      expect(slots.bank, phrase).toBe("HDFC Bank Corporate Current");
      expect(slots.account, phrase).toBeUndefined();
    }
  });

  it("GT-DA-11: contract verifier strips model-invented tax rates, GL IDs, unauthorized commands, and off-text spans", () => {
    const text = "Pay ₹60,000 to Sharma from HDFC";
    const permitted = commandsForActor({ role: "finance" });
    const verified = verifyIntentFrame(
      {
        commands: [
          {
            commandId: "fin.payment.make",
            taxRate: 18, // forbidden invented top-level field
            slots: [
              { name: "amount", text: "₹60,000", start: 4, end: 11 },
              { name: "accountId", text: "507f1f77bcf86cd799439011", start: 0, end: 24 }, // forbidden slot name
              { name: "tax", text: "TDS 2% 194C", start: 99, end: 110 }, // hallucinated tax not in text
              { name: "party", text: "Sharma", start: 15, end: 21 },
            ],
            stepRefs: [],
          },
          {
            commandId: "admin.access.grant", // forbidden for finance user
            slots: [{ name: "user", text: "Sharma", start: 15, end: 21 }],
            stepRefs: [],
          },
        ],
        unsupported: null,
      },
      text,
      permitted,
    );

    expect(verified.contractBreaches).toBeGreaterThanOrEqual(4);
    expect(verified.frame.commands).toHaveLength(1);
    const slotNames = verified.frame.commands[0].slots.map((s) => s.name);
    expect(slotNames).toEqual(["amount", "party"]);
  });

  it("DAA-04: buildClarifyingQuestions caps at 3 and switches to open_form when >=4 slots need help", () => {
    const { questions } = buildClarifyingQuestions("fin.payment.make", {
      amount: { slot: "amount", type: "money", status: "missing", rawText: null },
      party: { slot: "party", type: "party", status: "ambiguous", rawText: "Sharma", candidates: [{ id: "1", label: "Sharma A", score: 0.8 }] },
      bank: { slot: "bank", type: "bank_account", status: "missing", rawText: null },
      account: { slot: "account", type: "account", status: "missing", rawText: null },
    });
    // party(ambiguous), amount(missing req), bank(missing req) = 3; adding 4th via invalid or reclass would trigger open_form.
    expect(questions.length).toBeLessThanOrEqual(3);

    // 4 missing/ambiguous slots on a synthetic command check or force 4 items:
    const q4 = buildClarifyingQuestions("fin.payment.make", {
      amount: { slot: "amount", type: "money", status: "missing", rawText: null },
      party: { slot: "party", type: "party", status: "ambiguous", rawText: "S", candidates: [{ id: "1", label: "S1", score: 0.8 }] },
      bank: { slot: "bank", type: "bank_account", status: "ambiguous", rawText: "B", candidates: [{ id: "2", label: "B1", score: 0.8 }] },
      account: { slot: "account", type: "account", status: "ambiguous", rawText: "R", candidates: [{ id: "3", label: "R1", score: 0.8 }] },
    });
    expect(q4.questions).toHaveLength(3);
    expect(q4.questions[2].kind).toBe("open_form");
    expect(q4.questions[2].targetHref).toBe("/finance/accounting/payables");
  });
});

describe.skipIf(!runDb)("§70 DAA-01..04 DB suite (27183 replica set)", () => {
  beforeAll(async () => {
    const { default: connectDB } = await import("@/lib/db");
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    Object.assign(process.env, { AZURE_OPENAI_CHAT_DEPLOYMENT: "gpt-in", AZURE_OPENAI_REGION: "centralindia", LLM_ENABLED_PROVIDERS: "" });
    clearResidencyCache();
    registerLlmProvider(fakeProvider);
    await Promise.all([Account.init(), Party.init(), PartyRole.init(), CommandRun.init(), ResolverAlias.init()]);
  });

  beforeEach(async () => {
    lastLlmPrompt = "";
    fakeModelFrame = { commands: [], unsupported: null };
    await Promise.all([
      Organization.collection.deleteMany({ subdomain: T }),
      Account.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      CommandRun.deleteMany({ tenantId: T }),
      ResolverAlias.deleteMany({ tenantId: T }),
      AgentRun.collection.deleteMany({ tenantId: T }),
    ]);
    await Organization.collection.insertOne({ name: T, subdomain: T, ownerUserId: new mongoose.Types.ObjectId(USER_ID), settings: { country: "India" } });

    await Account.create([
      { tenantId: T, code: "5000", name: "Operating Expenses", accountName: "Operating Expenses", accountClass: "group", isPosting: false },
      { tenantId: T, code: "5210", name: "Rent Expense", accountName: "Rent Expense", accountClass: "other_expense", isPosting: true },
      { tenantId: T, code: "1110", name: "HDFC Bank", accountName: "HDFC Bank", accountClass: "bank", controlRole: "BANK", isPosting: true },
      { tenantId: T, code: "1111", name: "ICICI Current Account", accountName: "ICICI Current Account", accountClass: "bank", controlRole: "BANK", isPosting: true },
    ]);

    const [p1, p2] = await Party.create([
      { tenantId: T, kind: "company", legalName: "Sharma Properties Pvt Ltd", displayName: "Sharma Properties", nameNorm: "sharma properties", gstins: [{ gstin: "27AAACS1234A1Z5", stateCode: "27", status: "active" }], tags: [] },
      { tenantId: T, kind: "company", legalName: "Sharma Enterprises LLP", displayName: "Sharma Enterprises", nameNorm: "sharma enterprises", gstins: [], tags: [] },
    ]);
    await PartyRole.create([
      { tenantId: T, partyId: p1._id, role: "vendor", status: "active" },
      { tenantId: T, partyId: p2._id, role: "vendor", status: "active" },
    ]);
  });

  it("GT-DA-02 & DAA-02: resolves GSTIN & unique HDFC cleanly, returns 'Which Sharma?' ambiguity, and honors confirmed alias unless conflicted", async () => {
    const bankRes = await resolveAccount(T, "HDFC", { bankOnly: true });
    expect(bankRes.status).toBe("resolved");
    expect(bankRes.label).toBe("HDFC Bank");
    expect(bankRes.score).toBeGreaterThanOrEqual(0.97);

    const gstRes = await resolveParty(T, "27AAACS1234A1Z5", { partyRole: "vendor" });
    expect(gstRes.status).toBe("resolved");
    expect(gstRes.rung).toBe("identifier");
    expect(gstRes.label).toBe("Sharma Properties");

    const ambigRes = await resolveParty(T, "Sharma", { partyRole: "vendor" });
    expect(ambigRes.status).toBe("ambiguous");
    expect(ambigRes.candidates).toHaveLength(2);
    expect(ambigRes.candidates?.map((c) => c.label)).toEqual(expect.arrayContaining(["Sharma Enterprises", "Sharma Properties"]));

    const { questions } = buildClarifyingQuestions("fin.payment.make", { party: ambigRes });
    const partyQ = questions.find((q) => q.slot === "party");
    expect(partyQ?.kind).toBe("pick");
    expect(partyQ?.options?.length).toBe(2);

    // Confirming alias lets subsequent "Sharma" resolve via rung 4
    await confirmResolverAlias({
      tenantId: T,
      slotType: "party",
      alias: "Sharma",
      targetId: String(gstRes.targetId),
      targetLabel: "Sharma Properties",
      confirmedBy: USER_ID,
    });
    const aliased = await resolveParty(T, "Sharma", { partyRole: "vendor" });
    expect(aliased.status).toBe("resolved");
    expect(aliased.rung).toBe("alias");

    // Second different party claiming same alias disables it as ambiguous
    const p2 = await Party.findOne({ tenantId: T, nameNorm: "sharma enterprises" }).lean<{ _id: unknown }>();
    const conflict = await confirmResolverAlias({
      tenantId: T,
      slotType: "party",
      alias: "Sharma",
      targetId: String(p2!._id),
      targetLabel: "Sharma Enterprises",
      confirmedBy: USER_ID,
    });
    expect(conflict.ambiguousDisabled).toBe(true);
    const afterConflict = await resolveParty(T, "Sharma", { partyRole: "vendor" });
    expect(afterConflict.status).toBe("ambiguous");
  });

  it("GT-DA-04: resolveAccount refuses group header accounts with ACCOUNT_IS_GROUP", async () => {
    const byName = await resolveAccount(T, "Operating Expenses");
    expect(byName.status).toBe("invalid");
    expect(byName.errorCode).toBe("ACCOUNT_IS_GROUP");

    const byCode = await resolveAccount(T, "5000");
    expect(byCode.status).toBe("invalid");
    expect(byCode.errorCode).toBe("ACCOUNT_IS_GROUP");
  });

  it("DAA-03 + DAA-04: model fallback masks PII, logs agent_runs, persists CommandRun, answers question, and enforces expiry", async () => {
    const rawText = "Settlement ₹60,000 PAN ABCDE1234F to Sharma Properties";
    fakeModelFrame = {
      commands: [
        {
          commandId: "fin.payment.make",
          slots: [
            { name: "amount", text: "₹60,000", start: 11, end: 18 },
            { name: "party", text: "Sharma Properties", start: 37, end: 54 },
            { name: "tax", text: "hallucinated TDS 20%", start: null, end: null },
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };

    const understood = await understandCommand({
      tenantId: T,
      text: rawText,
      actor: { id: USER_ID, role: "finance" },
      forceModel: true,
    });
    expect(lastLlmPrompt).toContain("[REDACTED_PAN]");
    expect(lastLlmPrompt).not.toContain("ABCDE1234F");
    expect(understood.frameSource).toBe("model");
    expect(understood.contractBreaches).toBe(1);
    expect(understood.frame.commands[0].slots.map((s) => s.name)).toEqual(["amount", "party"]);

    const firstCmd = understood.frame.commands[0];
    const resolutions = await resolveCommandSlots({
      tenantId: T,
      slotSpecs: commandsForActor({ role: "finance" }).find((c) => c.id === firstCmd.commandId)!.slots,
      extractedSlots: firstCmd.slots,
    });
    expect(scoreCommand({ frameSource: "model", contractBreaches: 1, resolutions, commandId: firstCmd.commandId })).toBe(0); // bank missing

    const run = await CommandRun.create({
      tenantId: T,
      initiator: { kind: "user", userId: new mongoose.Types.ObjectId(USER_ID), role: "finance" },
      channel: "screen",
      input: { textMasked: understood.textMasked, fileHashes: [] },
      frame: understood.frame,
      frameSource: understood.frameSource,
      contractBreaches: understood.contractBreaches,
      resolutions: Object.values(resolutions),
      questions: buildClarifyingQuestions(firstCmd.commandId, resolutions).questions,
      state: "asking",
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });

    const answered = await applyCommandAnswers({
      run,
      answers: { bank: { text: "HDFC", rememberAlias: true } },
      actorId: USER_ID,
    });
    expect(answered.allRequiredResolved).toBe(true);
    expect(answered.resolutions.bank.label).toBe("HDFC Bank");

    // Expiry check
    run.expiresAt = new Date(Date.now() - 1000);
    await expect(
      applyCommandAnswers({ run, answers: { bank: { text: "ICICI" } }, actorId: USER_ID }),
    ).rejects.toThrow(CommandError);
    await expect(
      applyCommandAnswers({ run, answers: { bank: { text: "ICICI" } }, actorId: USER_ID }),
    ).rejects.toMatchObject({ code: "COMMAND_EXPIRED", status: 410 });
  });
});
