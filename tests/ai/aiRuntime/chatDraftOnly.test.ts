import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

process.env.MONGODB_URI = "mongodb://localhost:27017/aupulens_test_chat_draft_only";

import Account from "@/models/finance/Account";
import User from "@/models/auth/User";
import JournalEntry from "@/models/finance/JournalEntry";
import Asset from "@/models/finance/Asset";
import AiSchedule from "@/models/ai/AiSchedule";
import AiWorkflowRun from "@/models/ai/AiWorkflowRun";
import AiDecisionTrace from "@/models/ai/AiDecisionTrace";
import AiEvent from "@/models/ai/AiEvent";
import AiToolCall from "@/models/ai/AiToolCall";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";

/**
 * Owner decision (Nov 2026, client report B16, stabilization Phase 1): a run of AI-07 / AI-08 / AI-10 started from
 * AI chat never posts a journal, even with the tenant's autoPostSchedules policy on; it drafts instead and tells the
 * user the draft needs normal posting. The same run started any other way (scheduled/event/UI) still posts.
 */
const TENANT = "chat-draft-only-tenant";

let runWorkflow: typeof import("@/lib/aiRuntime/runtime/executor").runWorkflow;
let executeWorkflowProposal: typeof import("@/lib/aiRuntime/nl/workflowChatHandler").executeWorkflowProposal;
let CHAT_DRAFT_ONLY_NOTE: string;
let workflows: Record<string, any>;

const makeUser = async () =>
  String((await User.create({ tenantId: TENANT, name: "Finance User", email: `f-${Date.now()}-${Math.random()}@example.com`, phone: "9999999999", password: "hashed", role: "finance", status: "active" }))._id);
const makeAccount = async (account_type: string) =>
  String((await Account.create({ tenantId: TENANT, name: `Account ${account_type} ${Math.random()}`, code: `ACC-${Math.random().toString(36).slice(2, 8)}`, account_type, isActive: true, isLocked: false, status: "active" }))._id);

/** One approved schedule with a single pending period, shaped like each workflow's own tests. */
async function makeSchedule(workflowId: "AI-07" | "AI-08" | "AI-10") {
  const common = {
    tenantId: TENANT, status: "approved", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31"), frequency: "monthly", totalAmount: 12000, currency: "INR",
    basis: "stated", periods: [{ periodKey: "2026-01", dueDate: new Date("2026-01-31"), amount: 1000, status: "pending" }], recognisedToDate: 0, remaining: 12000,
    nextRunDate: new Date("2026-01-31"), createdByWorkflow: workflowId,
  };
  if (workflowId === "AI-07") {
    // An accrual reversal debits the accrued liability and credits the expense it accrued.
    return AiSchedule.create({ ...common, scheduleType: "accrual_reversal", sourceRef: { model: "PurchaseOrder", id: new mongoose.Types.ObjectId().toString() },
      debitAccountId: await makeAccount("liability_current"), creditAccountId: await makeAccount("expense") });
  }
  if (workflowId === "AI-08") {
    return AiSchedule.create({ ...common, scheduleType: "prepaid", sourceRef: { model: "Invoice", id: new mongoose.Types.ObjectId().toString() },
      debitAccountId: await makeAccount("expense"), creditAccountId: await makeAccount("asset_prepayments") });
  }
  const assetAccountId = await makeAccount("asset_fixed");
  const depAccountId = await makeAccount("expense_depreciation");
  const asset = await Asset.create({ tenantId: TENANT, name: `Printer ${Math.random()}`, purchaseDate: new Date("2026-01-01"), originalValue: 12000, salvageValue: 0, method: "linear", durationYears: 1, accounts: { assetAccountId, depreciationAccountId: depAccountId }, status: "posted" });
  return AiSchedule.create({ ...common, scheduleType: "depreciation", sourceRef: { model: "Asset", id: String(asset._id) }, debitAccountId: depAccountId, creditAccountId: assetAccountId });
}

const journalsFor = async (scheduleId: unknown) => {
  const s: any = await AiSchedule.findById(scheduleId).lean();
  const jeId = s.periods[0].journalEntryId;
  return { periodStatus: s.periods[0].status as string, journal: jeId ? ((await JournalEntry.findById(jeId).lean()) as any) : null };
};

describe("Chat-started schedule workflows are draft-only (owner decision B16)", () => {
  beforeAll(async () => {
    await mongoose.connect(process.env.MONGODB_URI!);
    await Promise.all([Account.init(), User.init(), JournalEntry.init(), Asset.init(), AiSchedule.init(), AiWorkflowRun.init(), AiDecisionTrace.init(), AiEvent.init(), AiToolCall.init(), AiWorkflowPolicy.init()]);
    ({ runWorkflow } = await import("@/lib/aiRuntime/runtime/executor"));
    ({ executeWorkflowProposal, CHAT_DRAFT_ONLY_NOTE } = await import("@/lib/aiRuntime/nl/workflowChatHandler"));
    (await import("@/lib/aiRuntime/bootstrap")).bootstrapAiRuntime();
    workflows = {
      "AI-07": (await import("@/lib/aiRuntime/workflows/ai-07-accrual-intelligence")).ai07AccrualIntelligence,
      "AI-08": (await import("@/lib/aiRuntime/workflows/ai-08-prepaid-schedule")).ai08PrepaidSchedule,
      "AI-10": (await import("@/lib/aiRuntime/workflows/ai-10-fixed-asset")).ai10FixedAsset,
    };
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  afterEach(async () => {
    await Promise.all([Account, User, JournalEntry, Asset, AiSchedule, AiWorkflowRun, AiDecisionTrace, AiEvent, AiToolCall, AiWorkflowPolicy].map((m: any) => m.deleteMany({})));
  });

  it.each(["AI-07", "AI-08", "AI-10"] as const)("%s with autoPostSchedules on: chat drafts only and says so; a normal run still posts", async (workflowId) => {
    const userId = await makeUser();
    await AiWorkflowPolicy.create({ tenantId: TENANT, workflowId, killSwitchEnabled: true, maxAutonomyLevel: "controlled_autonomous", confidenceThreshold: 0.1, autoPostSchedules: true });

    // Chat-started (Command Center confirm → executeWorkflowProposal → runWorkflowFromChat, triggerSource "chat").
    const viaChat = await makeSchedule(workflowId);
    const { result } = await executeWorkflowProposal(TENANT, userId, { workflowId, eventKey: "schedule.due", parameters: { scheduleId: String(viaChat._id) } });
    const chat = await journalsFor(viaChat._id);
    expect(chat.periodStatus).toBe("drafted");
    expect(chat.journal).toMatchObject({ status: "draft", voucherStatus: "draft" });
    expect(result.message).toContain(CHAT_DRAFT_ONLY_NOTE);

    // The same due period started outside chat keeps the tenant's opted-in auto-posting (behaviour unchanged).
    const scheduled = await makeSchedule(workflowId);
    await runWorkflow(workflows[workflowId], { tenantId: TENANT, eventKey: "schedule.due", payload: { scheduleId: String(scheduled._id), actingUserId: userId } });
    const normal = await journalsFor(scheduled._id);
    expect(normal.periodStatus).toBe("posted");
    expect(normal.journal).toMatchObject({ status: "posted", voucherStatus: "posted" });

    // Exactly one posted journal in total: the non-chat one.
    expect(await JournalEntry.countDocuments({ tenantId: TENANT, voucherStatus: "posted" })).toBe(1);
  });
});
