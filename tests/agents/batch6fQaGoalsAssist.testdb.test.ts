/**
 * Stage 6 Batch 6F verification suite:
 * - AGT-06 / G7 / EXP-AT-004: Cited Finance Q&A grounded strictly on live Schedule III statements
 *   (`buildStatement` + cellKey + drillUrl), via both `/api/v2/agents/ask` and `/api/finance/ai-assistant`
 * - S6-EXP-02 / S6-EXP-03: W6 Goal Tasks Planner (`AgentTask`) draft plan -> human approval gate ->
 *   durable step execution -> `waiting_human` pause -> resume -> `done`
 * - S6-EXP-07 / S6-EXP-08: `/api/assist` <150 ms coding autocomplete (rule -> coding_memory -> keyword,
 *   zero LLM calls)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import PostingRule from "@/models/finance/PostingRule";
import CodingMemory from "@/models/ai/CodingMemory";
import AgentTask from "@/models/ai/AgentTask";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiCloseState from "@/models/ai/AiCloseState";
import Counter from "@/models/shared/Counter";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { drillCell } from "@/lib/accounting/statements/drill";
import { hashDescription, partnerKeysForVendor } from "@/lib/agents/codingMemory";
import { POST as askPost } from "@/app/api/v2/agents/ask/route";
import { POST as financeAssistantPost } from "@/app/api/finance/ai-assistant/route";
import { GET as tasksGet, POST as tasksPost } from "@/app/api/v2/tasks/route";
import { POST as taskDecidePost } from "@/app/api/v2/tasks/[id]/decide/route";
import { POST as assistPost } from "@/app/api/assist/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6f";
const oid = () => new mongoose.Types.ObjectId();

const FINANCE_U = { id: oid().toString(), tenantId: T, role: "finance", name: "Arjun Finance", email: "arjun@batch6f.test" };
const ADMIN_U = { id: oid().toString(), tenantId: T, role: "admin", name: "Kavya Admin", email: "kavya@batch6f.test" };

function makeReq(url: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

function setSessionUser(u: { id: string; tenantId: string; role: string; name: string; email: string }) {
  (auth as any).mockResolvedValue({ user: u });
}

describe.skipIf(!runDb)("Batch 6F Cited Q&A, W6 Goal Planner & /api/assist (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      PostingRule.init(),
      CodingMemory.init(),
      AgentTask.init(),
      AiAttentionItem.init(),
      AiCloseState.init(),
      Counter.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    const q = { tenantId: T };
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      User.deleteMany(q),
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      JournalEntry.deleteMany(q),
      PostingRule.deleteMany(q),
      CodingMemory.deleteMany(q),
      AgentTask.deleteMany(q),
      AiAttentionItem.deleteMany(q),
      AiCloseState.deleteMany(q),
      Counter.deleteMany(q),
    ]);

    await Organization.create({
      name: "Batch 6F Test Org",
      subdomain: T,
      ownerUserId: ADMIN_U.id,
      isActive: true,
      settings: { ledger: { v2: { reports: true } } },
    });
    await User.create([
      { _id: FINANCE_U.id, tenantId: T, email: FINANCE_U.email, name: FINANCE_U.name, role: "finance", password: "TestPassword@123", phone: "9876543214", isActive: true },
      { _id: ADMIN_U.id, tenantId: T, email: ADMIN_U.email, name: ADMIN_U.name, role: "admin", password: "TestPassword@123", phone: "9876543215", isActive: true },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: ADMIN_U.id, rows: inStartingChart(["ind-as"]) });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
  });

  it("AGT-06 + G7 + EXP-AT-004: Answers Balance Sheet & P&L questions with exact live statement numbers, cellKeys, and drillable citations", async () => {
    const bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    const expAcc = await Account.findOne({ tenantId: T, accountClass: "other_expense" }).lean<any>();
    expect(bankAcc).toBeTruthy();
    expect(revAcc).toBeTruthy();
    expect(expAcc).toBeTruthy();

    const today = new Date();
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: ADMIN_U.id,
      header: { name: "JV-6F-REV", date: today, journalType: "general", ref: "SaaS Revenue Receipt" },
      lineIds: [
        { accountId: bankAcc._id, debit: 500_000, credit: 0, label: "Customer collection" },
        { accountId: revAcc._id, debit: 0, credit: 500_000, label: "SaaS annual subscription" },
      ],
    });
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: ADMIN_U.id,
      header: { name: "JV-6F-EXP", date: today, journalType: "general", ref: "Cloud Hosting Bill" },
      lineIds: [
        { accountId: expAcc._id, debit: 120_000, credit: 0, label: "Cloud hosting" },
        { accountId: bankAcc._id, debit: 0, credit: 120_000, label: "Cloud hosting payout" },
      ],
    });

    setSessionUser(ADMIN_U);
    const bsRes = await askPost(
      makeReq("/api/v2/agents/ask", "POST", { question: "What are our total assets on the balance sheet?" }),
    );
    expect(bsRes.status).toBe(200);
    const bsJson = await bsRes.json();
    expect(bsJson.mode).toBe("statement_cited");
    expect(bsJson.statement).toBe("bs");
    expect(bsJson.citations.length).toBeGreaterThanOrEqual(1);

    // Exact parity against Schedule III engine (`buildStatement`)
    const liveBs = await buildStatement({
      tenantId: T,
      type: "bs",
      from: bsJson.period.from,
      to: bsJson.period.to,
      columns: "total",
      compare: null,
      breakdown: [],
      filters: {},
    });
    const bsAssetRow = liveBs.rows.find((r) => /total assets/i.test(r.label));
    expect(bsAssetRow).toBeTruthy();
    const expectedAssetVal = bsAssetRow!.cells[bsAssetRow!.cells.length - 1].amount;
    expect(bsJson.citations[0].amount).toBe(expectedAssetVal);
    expect(expectedAssetVal).toBe(380_000);
    expect(bsJson.answer).toContain("3,80,000.00");
    expect(bsJson.citations[0].drillUrl).toContain("/api/finance/statements/drill?cellKey=");

    // Cited cellKey must resolve cleanly via ACC-13 drill engine
    const drilled = await drillCell(T, bsJson.citations[0].cellKey, "bs", { level: "accounts" });
    expect("groups" in drilled ? drilled.groups.length : 0).toBeGreaterThan(0);

    // Verify P&L cited Q&A works through `/api/finance/ai-assistant` too (role: finance)
    setSessionUser(FINANCE_U);
    const plRes = await financeAssistantPost(
      makeReq("/api/finance/ai-assistant", "POST", { message: "What is our total revenue and net profit in P&L?" }),
    );
    expect(plRes.status).toBe(200);
    const plJson = await plRes.json();
    expect(plJson.statement).toBe("pl");
    expect(plJson.citations.length).toBeGreaterThanOrEqual(1);
    expect(plJson.response).toContain("5,00,000.00");
  });

  it("EXP-AT-004: Explains October operating expense increase with 4 ranked P&L drivers, rupee deltas, and drillable cellKeys", async () => {
    const bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const rentAcc = await Account.findOne({ tenantId: T, code: "610310" }).lean<any>();
    const repairAcc = await Account.findOne({ tenantId: T, code: "610510" }).lean<any>();
    const marketingAcc = await Account.findOne({ tenantId: T, code: "610530" }).lean<any>();
    const travelAcc = await Account.findOne({ tenantId: T, code: "610610" }).lean<any>();
    expect(bankAcc && rentAcc && repairAcc && marketingAcc && travelAcc).toBeTruthy();

    // Baseline September expenses: ₹10,000 each = ₹40,000
    const sep = new Date("2026-09-15T10:00:00+05:30");
    for (const [idx, acc] of [rentAcc, repairAcc, marketingAcc, travelAcc].entries()) {
      await createPostedJournalEntry({
        tenantId: T,
        voucherType: "journal",
        createdBy: ADMIN_U.id,
        header: { name: `JV-SEP-${idx + 1}`, date: sep, journalType: "general", ref: "Sep opex baseline" },
        lineIds: [
          { accountId: acc._id, debit: 10_000, credit: 0, label: acc.name },
          { accountId: bankAcc._id, debit: 0, credit: 10_000, label: "Bank payout" },
        ],
      });
    }

    // October spike across all 4 drivers (+₹90k, +₹45k, +₹25k, +₹15k)
    const oct = new Date("2026-10-18T10:00:00+05:30");
    const octAmounts: Array<[any, number]> = [
      [marketingAcc, 100_000], // +₹90,000
      [rentAcc, 55_000],       // +₹45,000
      [repairAcc, 35_000],     // +₹25,000
      [travelAcc, 25_000],     // +₹15,000
    ];
    for (const [idx, [acc, amt]] of octAmounts.entries()) {
      await createPostedJournalEntry({
        tenantId: T,
        voucherType: "journal",
        createdBy: ADMIN_U.id,
        header: { name: `JV-OCT-${idx + 1}`, date: oct, journalType: "general", ref: "Oct opex increase" },
        lineIds: [
          { accountId: acc._id, debit: amt, credit: 0, label: acc.name },
          { accountId: bankAcc._id, debit: 0, credit: amt, label: "Bank payout" },
        ],
      });
    }

    setSessionUser(ADMIN_U);
    const res = await askPost(
      makeReq("/api/v2/agents/ask", "POST", { question: "Why did operating expenses rise in October 2026?" }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.mode).toBe("statement_cited");
    expect(json.statement).toBe("pl");
    expect(json.drivers).toHaveLength(4);
    expect(json.drivers[0].deltaAmount).toBe(90_000);
    expect(json.drivers[1].deltaAmount).toBe(45_000);
    expect(json.drivers[2].deltaAmount).toBe(25_000);
    expect(json.drivers[3].deltaAmount).toBe(15_000);
    expect(json.answer).toContain("90,000.00");

    // Each driver must drill cleanly through ACC-13 `drillCell`
    for (const driver of json.drivers) {
      expect(driver.drillUrl).toContain("/api/finance/statements/drill?cellKey=");
      const accountId = driver.accountId ?? driver.rowId.split(".acct.")[1];
      const drilled = await drillCell(T, driver.cellKey, "pl", { level: "lines", accountId });
      expect(drilled.level).toBe("lines");
      if (drilled.level === "lines") {
        expect(drilled.lines.length).toBeGreaterThan(0);
      }
    }
  });

  it("S6-EXP-02 + S6-EXP-03: W6 Goal Tasks require plan approval before execution, pause on wait_human checkpoint, and resume to completion", async () => {
    setSessionUser(FINANCE_U);

    // 1. Plan goal -> starts awaiting_plan_approval with 0 steps executed
    const createRes = await tasksPost(
      makeReq("/api/v2/tasks", "POST", { goal: "Run month-end close checklist" }),
    );
    expect(createRes.status).toBe(201);
    const createJson = await createRes.json();
    const taskId = String(createJson.task._id);
    expect(createJson.task.state).toBe("awaiting_plan_approval");
    expect(createJson.task.planState).toBe("draft");
    expect(createJson.task.plan.length).toBeGreaterThanOrEqual(4);
    expect(await AiAttentionItem.exists({ _id: createJson.attentionItemId, state: "open" })).toBeTruthy();

    // GET lists the task
    const listRes = await tasksGet();
    const listJson = await listRes.json();
    expect(listJson.tasks.some((t: any) => String(t._id) === taskId)).toBe(true);

    // 2. Approve plan (executes step 1 check_close_readiness)
    const approveRes = await taskDecidePost(
      makeReq(`/api/v2/tasks/${taskId}/decide`, "POST", { decision: "approve", runFirstStep: true }),
      { params: Promise.resolve({ id: taskId }) },
    );
    expect(approveRes.status).toBe(200);
    const approveJson = await approveRes.json();
    expect(approveJson.task.planState).toBe("approved");
    expect(approveJson.task.state).toBe("running");
    expect(approveJson.task.plan[0].status).toBe("done");

    // 3. Step 2 (generate_close_proposals) -> still running
    const step2Res = await taskDecidePost(
      makeReq(`/api/v2/tasks/${taskId}/decide`, "POST", { decision: "step" }),
      { params: Promise.resolve({ id: taskId }) },
    );
    expect(step2Res.status).toBe(200);
    expect((await step2Res.json()).task.plan[1].status).toBe("done");

    // 4. Step 3 (w6.wait_human) -> pauses in waiting_human state + creates Inbox checkpoint
    const step3Res = await taskDecidePost(
      makeReq(`/api/v2/tasks/${taskId}/decide`, "POST", { decision: "step" }),
      { params: Promise.resolve({ id: taskId }) },
    );
    expect(step3Res.status).toBe(200);
    const step3Json = await step3Res.json();
    expect(step3Json.task.state).toBe("waiting_human");
    expect(step3Json.task.plan[2].status).toBe("done");
    expect(
      await AiAttentionItem.exists({ tenantId: T, "subject.type": "AgentTask", "subject.id": taskId, state: "open" }),
    ).toBeTruthy();

    // 5. Resume after human checkpoint -> executes step 4 & finishes (`done`)
    const resumeRes = await taskDecidePost(
      makeReq(`/api/v2/tasks/${taskId}/decide`, "POST", { decision: "resume" }),
      { params: Promise.resolve({ id: taskId }) },
    );
    expect(resumeRes.status).toBe(200);
    const resumeJson = await resumeRes.json();
    expect(resumeJson.task.state).toBe("done");
    expect(resumeJson.task.plan[3].status).toBe("done");

    // 6. Rejecting another draft plan cancels cleanly without executing any steps
    const draft2Res = await tasksPost(
      makeReq("/api/v2/tasks", "POST", { goal: "Scan overdue receivables" }),
    );
    const task2Id = String((await draft2Res.json()).task._id);
    const rejRes = await taskDecidePost(
      makeReq(`/api/v2/tasks/${task2Id}/decide`, "POST", { decision: "reject", reason: "Not needed today" }),
      { params: Promise.resolve({ id: task2Id }) },
    );
    const rejJson = await rejRes.json();
    expect(rejJson.task.state).toBe("cancelled");
    expect(rejJson.task.planState).toBe("rejected");
  });

  it("S6-EXP-07 + S6-EXP-08: /api/assist responds under 150ms across PostingRule -> CodingMemory -> keyword tiers with zero LLM calls", async () => {
    await Account.create([
      { tenantId: T, code: "619810", name: "Office Rent", accountClass: "other_expense" },
      { tenantId: T, code: "619820", name: "Cloud Infrastructure", accountClass: "other_expense" },
    ]);
    const rentAcc = await Account.findOne({ tenantId: T, code: "619810" }).lean<any>();
    const cloudAcc = await Account.findOne({ tenantId: T, code: "619820" }).lean<any>();

    // Tier 1 fixture: active PostingRule for Acme Consulting
    await PostingRule.create({
      tenantId: T,
      eventType: "purchase.bill.posted",
      version: 1,
      active: true,
      when: 'vendorKey == "acme-consulting"',
      journal: "PUR",
      requiresApproval: false,
      amountUnit: "minor",
      lines: [
        { side: "D", account: { byCode: "619810" }, amount: "amountUntaxedMinor", label: "Office Rent" },
        { side: "C", account: { byRole: "ap_control" }, amount: "amountTotalMinor", label: "Trade Payables" },
      ],
    });

    // Tier 2 fixture: CodingMemory for AWS India (canonical key from partnerKeysForVendor)
    await CodingMemory.create({
      tenantId: T,
      partnerKey: partnerKeysForVendor({ name: "AWS India" })[0],
      partnerLabel: "AWS India",
      descriptionHash: hashDescription("AWS Cloud Hosting"),
      accountId: cloudAcc._id,
      accountCode: cloudAcc.code,
      accountName: cloudAcc.name,
      hsnSacCode: "998315",
      tdsSection: "194C",
      count: 4,
      teachEditCount: 0,
      autoApprovePattern: true,
    });

    setSessionUser(FINANCE_U);

    // 1. PostingRule hit
    const r1 = await assistPost(
      makeReq("/api/assist", "POST", { form: "bill", vendorName: "Acme Consulting", description: "Retainer" }),
    );
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.source).toBe("rule");
    expect(j1.primary.accountCode).toBe("619810");
    expect(j1.usedModel).toBe(false);
    expect(j1.latencyMs).toBeLessThan(150);

    // 2. CodingMemory hit
    const r2 = await assistPost(
      makeReq("/api/assist", "POST", { form: "bill", vendorName: "AWS India", description: "AWS Cloud Hosting" }),
    );
    expect(r2.status).toBe(200);
    const j2 = await r2.json();
    expect(j2.source).toBe("coding_memory");
    expect(j2.primary.accountCode).toBe("619820");
    expect(j2.primary.hsnSacCode).toBe("998315");
    expect(j2.usedModel).toBe(false);
    expect(j2.latencyMs).toBeLessThan(150);

    // 3. COA keyword + 194I TDS hint hit (no rule, no coding memory)
    const r3 = await assistPost(
      makeReq("/api/assist", "POST", { form: "expense", description: "Monthly office rent payment", amount: 60_000 }),
    );
    expect(r3.status).toBe(200);
    const j3 = await r3.json();
    expect(j3.source).toBe("keyword");
    expect(j3.primary.accountId).toBe(String(rentAcc._id));
    expect(j3.primary.tdsSection).toBe("194I");
    expect(j3.usedModel).toBe(false);
    expect(j3.latencyMs).toBeLessThan(150);
  });
});

