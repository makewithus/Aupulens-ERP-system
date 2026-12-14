/**
 * Stage 6 Batch 6A verification suite:
 * - Registry expansion, Finance agent aliases, AI-01..AI-30 catalog & mocked evals (D50)
 * - Strictest-wins policy merge, ₹50k Stage 6 default seed, tax-agent human floor (D46, D50, AC-UPG-008)
 * - Tool alias resolution + dual-name audit persistence (AC-UPG-007)
 * - Organization.settings.ai.nativeNav default false & ledger_balances hash invariance (AC-UPG-004)
 * - Durable AgentTask plan approval, wait_human pause/resume, and budget guard (D45)
 * - Extended books-health invariants INV-4, INV-6, INV-8 (info), INV-9 (>10m), INV-10 + repair proposal (D51, AGT-07)
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiToolCall from "@/models/ai/AiToolCall";
import AiEvent from "@/models/ai/AiEvent";
import AgentTask from "@/models/ai/AgentTask";
import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import BankStatement from "@/models/finance/BankStatement";
import LedgerBalance from "@/models/finance/LedgerBalance";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { AGENTS, getAgent, linkedWorkflowIds, resolveAgentId } from "@/lib/agents/registry";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import {
  DEFAULT_STAGE6_ROUTINE_CAP_MINOR,
  seedStage6DefaultPolicies,
  updatePolicy,
} from "@/lib/agents/autonomy";
import { agentAutonomy } from "@/lib/agents/proposals";
import { AI_WORKFLOW_CARD_META, AI_WORKFLOW_LABELS } from "@/lib/aiRuntime/workflows/catalog";
import { callTool, registerTool, registerToolAlias } from "@/lib/aiRuntime/tools/registry";
import {
  approveAgentTaskPlan,
  createAgentTask,
  registerTaskStepHandler,
  resumeAgentTask,
  runDueAgentTasks,
} from "@/lib/agents/taskExecutor";
import { checkTenantBooksHealth, runBooksHealthMonitor } from "@/lib/platform/monitoring";
import { AI_AUTONOMY_LEVEL, AI_EVENT_STATUS, AI_TOOL_SIDE_EFFECT, DOCUMENT_STATUS } from "@/lib/constants/statuses";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6a";
const oid = () => new mongoose.Types.ObjectId();
const ADMIN = { kind: "user" as const, id: oid().toString(), role: "admin", name: "Admin" };

describe("Batch 6A Pure Registry, Catalog & Eval Suites", () => {
  it("resolves Finance agents, PRD aliases, tax human-only floor, all 30 AI labels, and mocked evals", () => {
    expect(resolveAgentId("payables")).toBe("ap-clerk");
    expect(resolveAgentId("reconcile")).toBe("bank-matcher");
    expect(resolveAgentId("collections")).toBe("ar-collector");
    expect(resolveAgentId("close")).toBe("close-manager");
    expect(getAgent("tax-agent")?.defaultAutonomy).toBe("never_autonomous");
    expect(linkedWorkflowIds("payables")).toEqual(expect.arrayContaining(["ap-clerk", "AI-01", "AI-02", "AI-06"]));

    for (let i = 1; i <= 30; i += 1) {
      const id = `AI-${String(i).padStart(2, "0")}`;
      expect(AI_WORKFLOW_LABELS[id]).toBeTruthy();
      expect(AI_WORKFLOW_CARD_META[id]?.agentId).toBeTruthy();
    }

    const report = runMockedFinanceEvalSuites();
    const financeEvals = AGENTS.filter((a) => a.module === "finance" || a.id === "ap-clerk").map((a) => a.evalSet);
    for (const ev of financeEvals) {
      expect(report[ev]?.passed).toBe(true);
      expect(report[ev]?.score).toBeGreaterThanOrEqual(0.9);
    }
  });
});

describe.skipIf(!runDb)("Batch 6A DB Integration (27183 replica set)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      AiWorkflowPolicy.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiToolCall.init(),
      AiEvent.init(),
      AgentTask.init(),
      Account.init(),
      JournalEntry.init(),
      Invoice.init(),
      BankStatement.init(),
      LedgerBalance.init(),
      DocumentAudit.init(),
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      AiWorkflowPolicy.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiToolCall.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
      AgentTask.deleteMany({ tenantId: T }),
      Account.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      Invoice.deleteMany({ tenantId: T }),
      BankStatement.deleteMany({ tenantId: T }),
      LedgerBalance.deleteMany({ tenantId: T }),
      Organization.collection.deleteMany({ subdomain: T }),
    ]);
    await mongoose.connection.collection("doc_audits").deleteMany({ tenantId: T });
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("enforces tax-agent human-only floor (AC-UPG-008), ₹50k defaults (D46), and strictest-wins merge (D50)", async () => {
    await seedStage6DefaultPolicies(T);
    const bankPolicy = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: "bank-matcher" }).lean();
    expect(bankPolicy?.valueCapMinor).toBe(DEFAULT_STAGE6_ROUTINE_CAP_MINOR);
    expect(bankPolicy?.killSwitchEnabled).toBe(false); // D42h opt-in stays off by default

    await expect(updatePolicy(T, "tax-agent", { killSwitchEnabled: true }, ADMIN)).rejects.toMatchObject({
      code: "NEVER_AUTONOMOUS",
      status: 422,
    });
    await expect(updatePolicy(T, "tax", { maxAutonomyLevel: "execute" }, ADMIN)).rejects.toMatchObject({
      code: "NEVER_AUTONOMOUS",
      status: 422,
    });

    await updatePolicy(T, "payables", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, ADMIN);
    expect(await agentAutonomy(T, "ap-clerk")).toBe("execute");

    // Linked AI-06 disabled or capped lower demotes ap-clerk (strictest wins)
    await AiWorkflowPolicy.create({
      tenantId: T,
      workflowId: "AI-06",
      enabled: true,
      killSwitchEnabled: true,
      maxAutonomyLevel: "recommend",
    });
    expect(await agentAutonomy(T, "ap-clerk")).toBe("recommend");
  });

  it("resolves spec tool aliases cleanly and dual-logs both names (AC-UPG-007)", async () => {
    registerTool({
      name: "batch6a_canonical_tool",
      description: "Test internal_state tool for AC-UPG-007",
      sideEffect: AI_TOOL_SIDE_EFFECT.DRAFT,
      reversible: true,
      maxAutonomyLevel: AI_AUTONOMY_LEVEL.DRAFT,
      category: "internal_state",
      handler: async (args) => ({ ok: true, echo: args.value }),
    });
    registerToolAlias("spec.batch6a_alias", "batch6a_canonical_tool");

    const { result, record } = await callTool<{ ok: boolean; echo: string }>(
      "spec.batch6a_alias",
      { value: "hi" },
      { tenantId: T, runId: oid().toString(), requestedAutonomy: AI_AUTONOMY_LEVEL.DRAFT },
      { idempotencyKey: "k-alias-1" },
    );

    expect(result).toEqual({ ok: true, echo: "hi" });
    expect(record.tool).toBe("batch6a_canonical_tool");
    expect(record.invokedTool).toBe("spec.batch6a_alias");
    expect(record.canonicalTool).toBe("batch6a_canonical_tool");

    const row = await AiToolCall.findOne({ tenantId: T, idempotencyKey: "k-alias-1" }).lean();
    expect(row).toMatchObject({
      toolName: "batch6a_canonical_tool",
      invokedTool: "spec.batch6a_alias",
      canonicalTool: "batch6a_canonical_tool",
      status: "succeeded",
    });
  });

  it("defaults Organization.settings.ai.nativeNav to false and preserves ledger_balances hash (AC-UPG-004)", async () => {
    const org = await Organization.create({ name: "Stage6 Test Org", subdomain: T, ownerUserId: oid() });
    expect(org.settings?.ai?.nativeNav).toBe(false);

    const acctId = oid();
    await LedgerBalance.create({ tenantId: T, accountId: acctId, fiscalYear: "2026-27", period: "2026-12", debitMinor: 50_000, creditMinor: 0, netMinor: 50_000, lineCount: 1 });
    const hash = async () => {
      const rows = await LedgerBalance.find({ tenantId: T }).sort({ accountId: 1, period: 1 }).lean();
      return crypto.createHash("sha256").update(JSON.stringify(rows.map((r) => ({ a: String(r.accountId), d: r.debitMinor, c: r.creditMinor })))).digest("hex");
    };
    const before = await hash();
    await Organization.updateOne({ _id: org._id }, { $set: { "settings.ai.nativeNav": true } });
    await Organization.updateOne({ _id: org._id }, { $set: { "settings.ai.nativeNav": false } });
    expect(await hash()).toBe(before);
  });

  it("executes approved AgentTask durably step-by-step across wait_human pause and resume (D45)", async () => {
    registerTaskStepHandler("b6a_step", async (step) => ({ ok: true, output: { did: step.stepId } }));

    const task = await createAgentTask({
      tenantId: T,
      goal: "Run month-end pre-close prep",
      plan: [
        { stepId: "s1", title: "Compute balance summary", kind: "b6a_step" },
        { stepId: "s2", title: "Wait for CFO sign-off", kind: "wait_human" },
        { stepId: "s3", title: "Finalize prep", kind: "b6a_step" },
      ],
    });
    expect(task.state).toBe("awaiting_plan_approval");
    expect(await runDueAgentTasks({ tenantId: T })).toMatchObject({ processed: 0 });

    await approveAgentTaskPlan(T, String(task._id));
    const mid = await runDueAgentTasks({ tenantId: T, maxStepsTotal: 10 });
    expect(mid.waitingHuman).toBeGreaterThanOrEqual(1);

    const paused = await AgentTask.findById(task._id).lean();
    expect(paused?.state).toBe("waiting_human");
    expect(paused?.currentStepIndex).toBe(2);

    await resumeAgentTask(T, String(task._id));
    await runDueAgentTasks({ tenantId: T, maxStepsTotal: 10 });
    const done = await AgentTask.findById(task._id).lean();
    expect(done?.state).toBe("done");
    expect(done?.budget.stepsUsed).toBe(3);

    // Budget exhaustion guard
    const tight = await createAgentTask({
      tenantId: T,
      goal: "Budget fail check",
      plan: [
        { stepId: "b1", title: "One", kind: "b6a_step" },
        { stepId: "b2", title: "Two", kind: "b6a_step" },
      ],
      budget: { maxSteps: 1 },
    });
    await approveAgentTaskPlan(T, String(tight._id));
    await runDueAgentTasks({ tenantId: T, maxStepsTotal: 5 });
    expect((await AgentTask.findById(tight._id).lean())?.state).toBe("failed");
  });

  it("detects INV-4, INV-6, INV-9 (>10m), INV-10, keeps INV-8 informational, and raises deduped repair proposals (D51)", async () => {
    const groupAcct = await Account.create({ tenantId: T, code: "510000", name: "Group Header", accountClass: "group", isPosting: false });
    const cashAcct = await Account.create({ tenantId: T, code: "111000", name: "HDFC Bank", accountClass: "bank", account_type: "asset_cash", isPosting: true });
    await Account.create({ tenantId: T, code: "112000", name: "Trade Receivables", accountClass: "trade_receivable", account_type: "asset_receivable", isPosting: true });

    await JournalEntry.create({
      tenantId: T,
      header: { name: "JV/6A/1", journalNumber: "JV/6A/1", date: new Date("2026-12-01T10:00:00Z"), journalType: "general" },
      lineIds: [
        { accountId: groupAcct._id, debit: 500, credit: 0 },
        { accountId: cashAcct._id, debit: 0, credit: 500 },
      ],
      status: DOCUMENT_STATUS.POSTED,
      createdBy: oid(),
    });

    await Invoice.create({
      tenantId: T,
      name: "INV/6A/1",
      partnerId: oid(),
      moveType: "out_invoice",
      state: DOCUMENT_STATUS.POSTED,
      paymentState: "not_paid",
      amountUntaxed: 500,
      amountTax: 0,
      amountTotal: 500,
      amountResidual: 500,
      createdBy: oid(),
    });

    await BankStatement.create({
      tenantId: T,
      header: { name: "STMT/6A", journalId: cashAcct._id, date: new Date("2026-12-01"), balance_start: 0, balance_end_real: 999 },
      lineIds: [],
      status: DOCUMENT_STATUS.POSTED,
    });

    const stuckAt = new Date(Date.now() - 15 * 60_000);
    await AiEvent.collection.insertOne({
      tenantId: T,
      stream: "business",
      eventKey: "purchase.bill.posted",
      dedupeKey: "stuck-10m",
      status: AI_EVENT_STATUS.PROCESSING,
      leaseUntil: stuckAt,
      createdAt: stuckAt,
      updatedAt: stuckAt,
      payload: { documentId: "doc-1" },
    });

    // Clean check fails INV-4, INV-6, INV-9 (>10m), INV-10 while keeping INV-8 informational
    const health = await checkTenantBooksHealth(T);
    expect(health.failures.inv4).toMatch(/AR diff/);
    expect(health.failures.inv6).toMatch(/group\/inactive\/archived/);
    expect(health.failures.inv10).toMatch(/HDFC|Account/);
    expect(health.failures.outbox).toMatch(/10 minutes/);
    expect(health.info?.inv8).toMatchObject({ ok: true, informational: true });
    expect((health.failures as Record<string, unknown>).inv8).toBeUndefined();
    expect(health.repairProposals?.inv6).toBeTruthy();

    await runBooksHealthMonitor({ tenantIds: [T] });
    await runBooksHealthMonitor({ tenantIds: [T] }); // Idempotent second run -> no duplicate proposal!
    expect(await AiActionProposal.countDocuments({ tenantId: T, agentId: "books-health", "subject.id": "books_health:inv6" })).toBe(1);
  });
});

