/**
 * Stage 6 Batch 6E verification suite:
 * - EXP-AT-005 / AIN-03 / AGT-08a / UI-06: Close Cockpit (reusing AI-13 computeAndPersistCloseReadiness),
 *   hard-blocker detection, real ledger variance commentary, and close proposals without mutating PeriodClosing prematurely
 * - EXP-AT-011: Two-person period close lock via PlatformApprovalPolicy/PlatformApprovalRequest
 *   (Person A blocked on self-approval with 403 SOD_VIOLATION; Person B locks PeriodClosing + tamper-evident DocumentAudit)
 * - AGT-08c: Receivables & Collections agent (`ar-collector`) drafts reminders & severe credit-hold proposals
 *   while strictly skipping any invoice with an open `AiDispute`
 * - EXP-AT-010: Weekly reversal sampling auto-demotes autonomous agent (>5% reversal rate) back to checkpoint mode
 * - EXP-HIL-003 / EXP-AT-006: Bulk-decide rubber-stamp detection flags rapid zero-edit >=5 approvals (<1s avg)
 *   without false-positiving deliberate (>=1s avg) or edited reviews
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
import PeriodClosing from "@/models/finance/PeriodClosing";
import AiCloseState from "@/models/ai/AiCloseState";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiDispute, { AI_DISPUTE_STATUS } from "@/models/ai/AiDispute";
import AiEvent from "@/models/ai/AiEvent";
import Counter from "@/models/shared/Counter";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { verifyAuditChain } from "@/lib/audit/chain";
import { evaluateWeeklyAgentSample } from "@/lib/aiRuntime/audit/sampling";
import { propose } from "@/lib/agents/proposals";
import { GET as closeCockpitGet, POST as closeCockpitPost } from "@/app/api/finance/close/cockpit/route";
import { POST as closeDecidePost } from "@/app/api/finance/close/requests/[id]/decide/route";
import { POST as collectionsScanPost } from "@/app/api/finance/receivables/collections/route";
import { POST as bulkDecidePost } from "@/app/api/v2/proposals/bulk-decide/route";
import {
  AI_AUTONOMY_LEVEL,
  DOCUMENT_STATUS,
  PERIOD_CLOSING_STATUS,
  SALES_INVOICE_STATUS,
} from "@/lib/constants/statuses";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6e";
const oid = () => new mongoose.Types.ObjectId();

const PERSON_A = { id: oid().toString(), tenantId: T, role: "finance", name: "Arjun (Initiator)", email: "arjun@batch6e.test" };
const PERSON_B = { id: oid().toString(), tenantId: T, role: "finance", name: "Meera (Second Approver)", email: "meera@batch6e.test" };
const ADMIN_U = { id: oid().toString(), tenantId: T, role: "admin", name: "Kavya Admin", email: "kavya@batch6e.test" };

function makeReq(url: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

function setSessionUser(u: { id: string; tenantId: string; role: string; name: string; email: string }) {
  (auth as any).mockResolvedValue({ user: u });
}

describe.skipIf(!runDb)("Batch 6E Close Cockpit, Collections, Weekly Demotion & EXP-HIL-003 (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      PeriodClosing.init(),
      AiCloseState.init(),
      AiWorkflowPolicy.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiDispute.init(),
      AiEvent.init(),
      Counter.init(),
      Customer.init(),
      (SalesInvoice as any).init(),
      PlatformApprovalPolicy.init(),
      PlatformApprovalRequest.init(),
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
      PeriodClosing.deleteMany(q),
      AiCloseState.deleteMany(q),
      AiWorkflowPolicy.deleteMany(q),
      AiActionProposal.deleteMany(q),
      AiAttentionItem.deleteMany(q),
      AiDispute.deleteMany(q),
      AiEvent.deleteMany(q),
      Counter.deleteMany(q),
      Customer.deleteMany(q),
      (SalesInvoice as any).deleteMany(q),
      PlatformApprovalPolicy.deleteMany(q),
      PlatformApprovalRequest.deleteMany(q),
    ]);
    await mongoose.connection.collection("doc_audits").deleteMany(q);
    await mongoose.connection.collection("audit_chain_heads").deleteMany(q);

    await Organization.create({
      name: "Batch 6E Test Org",
      subdomain: T,
      ownerUserId: ADMIN_U.id,
      isActive: true,
      settings: { ledger: { v2: { reports: true } } },
    });
    await User.create([
      { _id: PERSON_A.id, tenantId: T, email: PERSON_A.email, name: PERSON_A.name, role: "finance", password: "TestPassword@123", phone: "9876543211", isActive: true },
      { _id: PERSON_B.id, tenantId: T, email: PERSON_B.email, name: PERSON_B.name, role: "finance", password: "TestPassword@123", phone: "9876543212", isActive: true },
      { _id: ADMIN_U.id, tenantId: T, email: ADMIN_U.email, name: ADMIN_U.name, role: "admin", password: "TestPassword@123", phone: "9876543213", isActive: true },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: ADMIN_U.id, rows: inStartingChart(["ind-as"]) });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
  });

  it("EXP-AT-005 + EXP-AT-011: Close Cockpit computes readiness + real variance commentary & enforces two-person period lock (SOD_VIOLATION)", async () => {
    const bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    expect(bankAcc).toBeTruthy();
    expect(revAcc).toBeTruthy();

    // Prior month (Oct 2026): ₹1,00,000; Current month (Nov 2026): ₹2,50,000
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: ADMIN_U.id,
      header: {
        name: "JV-OCT-001",
        date: new Date(Date.UTC(2026, 9, 15)),
        journalType: "general",
        ref: "October enterprise billing",
      },
      lineIds: [
        { accountId: bankAcc._id, debit: 100_000, credit: 0, label: "Oct billing" },
        { accountId: revAcc._id, debit: 0, credit: 100_000, label: "Oct billing" },
      ],
    });
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: ADMIN_U.id,
      header: {
        name: "JV-NOV-001",
        date: new Date(Date.UTC(2026, 10, 12)),
        journalType: "general",
        ref: "November enterprise billing",
      },
      lineIds: [
        { accountId: bankAcc._id, debit: 250_000, credit: 0, label: "Nov billing" },
        { accountId: revAcc._id, debit: 0, credit: 250_000, label: "Nov billing" },
      ],
    });

    // Unposted draft journal inside Nov 2026 -> creates hard blocker
    const draftJe = await JournalEntry.create({
      tenantId: T,
      header: { name: "JV-NOV-DRAFT", date: new Date(Date.UTC(2026, 10, 20)), journalType: "general" },
      lineIds: [
        { accountId: bankAcc._id, debit: 5000, credit: 0, label: "Draft adjust" },
        { accountId: revAcc._id, debit: 0, credit: 5000, label: "Draft adjust" },
      ],
      totals: { amountTotal: 5000 },
      voucherType: "journal",
      status: DOCUMENT_STATUS.DRAFT,
    });

    const period = await PeriodClosing.create({
      tenantId: T,
      name: "November 2026",
      fiscalYear: 2026,
      month: 11,
      status: PERIOD_CLOSING_STATUS.OPEN,
      createdBy: ADMIN_U.id,
    });

    setSessionUser(PERSON_A);
    const cockpitRes = await closeCockpitGet(makeReq(`/api/finance/close/cockpit?periodClosingId=${period._id}`));
    expect(cockpitRes.status).toBe(200);
    const cockpitJson = await cockpitRes.json();

    // Reuses AI-13 without mutating PeriodClosing
    expect(cockpitJson.readiness?.period).toBe("2026-11");
    expect(await AiCloseState.exists({ tenantId: T, period: "2026-11" })).toBeTruthy();
    const stillOpen = await PeriodClosing.findById(period._id).lean<any>();
    expect(stillOpen.status).toBe(PERIOD_CLOSING_STATUS.OPEN);

    // Real ledger variance commentary (+₹1,50,000 vs Oct)
    const revVariance = (cockpitJson.varianceCommentary as Array<any>).find((v) => v.accountId === String(revAcc._id));
    expect(revVariance).toBeTruthy();
    expect(revVariance.priorAmount).toBe(100_000);
    expect(revVariance.currentAmount).toBe(250_000);
    expect(revVariance.variance).toBe(150_000);
    expect(revVariance.commentary).toContain("increased by ₹1,50,000.00");

    // Generate close proposals flags the draft journal once
    const genRes1 = await closeCockpitPost(
      makeReq("/api/finance/close/cockpit", "POST", { action: "generate_proposals", fiscalYear: 2026, month: 11 }),
    );
    const genJson1 = await genRes1.json();
    expect(genJson1.draftJournalsFlagged).toBe(1);

    // Initiating lock with hard blocker fails cleanly (409 HARD_BLOCKERS_PRESENT)
    const blockedInit = await closeCockpitPost(
      makeReq("/api/finance/close/cockpit", "POST", { action: "initiate_lock", periodClosingId: String(period._id) }),
    );
    expect(blockedInit.status).toBe(409);
    const blockedJson = await blockedInit.json();
    expect(blockedJson.code).toBe("HARD_BLOCKERS_PRESENT");

    // Non-admin cannot override hard blocker (403 FORBIDDEN)
    const forbidOverride = await closeCockpitPost(
      makeReq("/api/finance/close/cockpit", "POST", {
        action: "initiate_lock",
        periodClosingId: String(period._id),
        overrideReason: "Trying to override without permission",
      }),
    );
    expect(forbidOverride.status).toBe(403);

    // Resolve blocker by posting the draft journal
    await JournalEntry.deleteOne({ _id: draftJe._id });

    // Person A initiates two-person period lock
    const initRes = await closeCockpitPost(
      makeReq("/api/finance/close/cockpit", "POST", { action: "initiate_lock", periodClosingId: String(period._id) }),
    );
    expect(initRes.status).toBe(200);
    const initJson = await initRes.json();
    const requestId = String(initJson.request._id);
    expect(initJson.request.status).toBe("pending");
    expect((await PeriodClosing.findById(period._id).lean<any>()).status).toBe(PERIOD_CLOSING_STATUS.OPEN);

    // Person A attempts self-approval -> 403 SOD_VIOLATION (EXP-AT-011)
    const selfApproveRes = await closeDecidePost(
      makeReq(`/api/finance/close/requests/${requestId}/decide`, "POST", { decision: "approve" }),
      { params: Promise.resolve({ id: requestId }) },
    );
    expect(selfApproveRes.status).toBe(403);
    expect((await selfApproveRes.json()).code).toBe("SOD_VIOLATION");
    expect((await PeriodClosing.findById(period._id).lean<any>()).status).toBe(PERIOD_CLOSING_STATUS.OPEN);

    // Person B co-approves -> Period locked with dual signers + valid audit chain
    setSessionUser(PERSON_B);
    const approveRes = await closeDecidePost(
      makeReq(`/api/finance/close/requests/${requestId}/decide`, "POST", { decision: "approve", note: "Month-end checks verified" }),
      { params: Promise.resolve({ id: requestId }) },
    );
    expect(approveRes.status).toBe(200);
    const approveJson = await approveRes.json();
    expect(approveJson.decision).toBe("approved");

    const lockedPeriod = await PeriodClosing.findById(period._id).lean<any>();
    expect(lockedPeriod.status).toBe(PERIOD_CLOSING_STATUS.LOCKED);
    expect(String(lockedPeriod.lockedBy)).toBe(PERSON_A.id);
    expect(String(lockedPeriod.coApprovedBy)).toBe(PERSON_B.id);

    const chainCheck = await verifyAuditChain(T);
    expect(chainCheck.ok).toBe(true);
  });

  it("AGT-08c: AR collector drafts staged reminders and severe credit hold proposals while strictly skipping open AiDispute invoices", async () => {
    const cust = await Customer.create({
      tenantId: T,
      createdBy: ADMIN_U.id,
      header: { name: "Kalinga Mining Pvt Ltd", is_company: true },
      contact_details: { email: "ap@kalingamining.test" },
    });

    const disputedInv = await (SalesInvoice as any).create({
      tenantId: T,
      number: "SINV-DISPUTED-01",
      type: "Regular",
      customerId: cust._id,
      invoiceDate: new Date(Date.now() - 50 * 86_400_000),
      dueDate: new Date(Date.now() - 25 * 86_400_000),
      lineItems: [{ name: "Machined Housing", qty: 1, unitPrice: 25_000, lineTotal: 25_000 }],
      taxableAmount: 25_000,
      totalAmount: 25_000,
      status: SALES_INVOICE_STATUS.OVERDUE,
      createdBy: ADMIN_U.id,
    });

    const undisputedInv = await (SalesInvoice as any).create({
      tenantId: T,
      number: "SINV-SEVERE-02",
      type: "Regular",
      customerId: cust._id,
      invoiceDate: new Date(Date.now() - 120 * 86_400_000),
      dueDate: new Date(Date.now() - 95 * 86_400_000),
      lineItems: [{ name: "Precision Rotor", qty: 1, unitPrice: 600_000, lineTotal: 600_000 }],
      taxableAmount: 600_000,
      totalAmount: 600_000,
      status: SALES_INVOICE_STATUS.OVERDUE,
      createdBy: ADMIN_U.id,
    });

    await AiDispute.create({
      tenantId: T,
      workflowId: "AI-05",
      subjectModel: "SalesInvoice",
      subjectId: disputedInv._id,
      customerId: String(cust._id),
      reason: "Damaged goods transit claim",
      detectedBasis: "customer_email",
      amount: 25_000,
      status: AI_DISPUTE_STATUS.OPEN,
    });

    setSessionUser(PERSON_A);
    const res1 = await collectionsScanPost(makeReq("/api/finance/receivables/collections", "POST", {}));
    expect(res1.status).toBe(200);
    const json1 = await res1.json();

    expect(json1.reminderProposalsCreated).toBe(1);
    expect(json1.creditHoldProposalsCreated).toBe(1);
    expect(json1.skippedDisputed).toHaveLength(1);
    expect(json1.skippedDisputed[0].invoiceId).toBe(String(disputedInv._id));

    // Disputed invoice NEVER gets a proposal
    const disputedProposals = await AiActionProposal.find({
      tenantId: T,
      "subject.id": String(disputedInv._id),
    }).lean();
    expect(disputedProposals).toHaveLength(0);

    // Undisputed overdue invoice stays drafted (`proposed`), never auto-sent before human approval
    const msgProposal = await AiActionProposal.findOne({
      tenantId: T,
      agentId: "ar-collector",
      actionType: "message_draft",
      "subject.id": String(undisputedInv._id),
    }).lean<any>();
    expect(msgProposal).toBeTruthy();
    expect(msgProposal.status).toBe("proposed");
    expect(msgProposal.params.to).toBe("ap@kalingamining.test");
    expect(await AiEvent.countDocuments({ tenantId: T, eventKey: "agent.message.approved" })).toBe(0);

    // Re-run scan is idempotent (no duplicate proposals)
    const res2 = await collectionsScanPost(makeReq("/api/finance/receivables/collections", "POST", {}));
    const json2 = await res2.json();
    expect(json2.reminderProposalsCreated).toBe(0);
    expect(json2.creditHoldProposalsCreated).toBe(0);
  });

  it("EXP-AT-010: Weekly reversal sampling auto-demotes autonomous agent when sampled reversals exceed 5% while leaving clean agents intact", async () => {
    await AiWorkflowPolicy.create([
      {
        tenantId: T,
        workflowId: "expense-agent",
        agentId: "expense-agent",
        autonomyLevel: AI_AUTONOMY_LEVEL.CONTROLLED_AUTONOMOUS,
        maxAutonomyLevel: AI_AUTONOMY_LEVEL.CONTROLLED_AUTONOMOUS,
        mode: "agent_auto",
        checkpoint: "first_time",
        enabled: true,
        paused: false,
      },
      {
        tenantId: T,
        workflowId: "ap-clerk",
        agentId: "ap-clerk",
        autonomyLevel: AI_AUTONOMY_LEVEL.CONTROLLED_AUTONOMOUS,
        maxAutonomyLevel: AI_AUTONOMY_LEVEL.CONTROLLED_AUTONOMOUS,
        mode: "agent_auto",
        checkpoint: "first_time",
        enabled: true,
        paused: false,
      },
    ]);

    const { appendAudit } = await import("@/lib/audit/chain");
    // Seed 10 autonomous expense-agent audits in last 7 days, with 2 reversed (`20% > 5%`)
    const expAudits: any[] = [];
    for (let i = 0; i < 10; i++) {
      expAudits.push(
        await appendAudit({
          tenantId: T,
          objectType: "finance.journal",
          objectId: oid(),
          docNumber: `JV-EXP-${i}`,
          action: "create",
          actor: { kind: "agent", id: "expense-agent" },
          agent: { agentId: "expense-agent", autonomous: true },
        }),
      );
    }
    for (const revTarget of expAudits.slice(0, 2)) {
      await appendAudit({
        tenantId: T,
        objectType: "finance.journal",
        objectId: revTarget.docId,
        docNumber: revTarget.docNumber,
        action: "undo",
        actor: { kind: "user", id: PERSON_A.id },
        undoOf: revTarget._id,
        reasonCode: "WRONG_ACCOUNT",
      });
    }

    // Seed 10 clean ap-clerk autonomous audits (0 reversals)
    for (let i = 0; i < 10; i++) {
      await appendAudit({
        tenantId: T,
        objectType: "finance.bill",
        objectId: oid(),
        docNumber: `BILL-${i}`,
        action: "create",
        actor: { kind: "agent", id: "ap-clerk" },
        agent: { agentId: "ap-clerk", autonomous: true },
      });
    }

    const result = await evaluateWeeklyAgentSample(T);
    expect(result.demotedAgentIds).toEqual(["expense-agent"]);

    const demotedPolicy = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: "expense-agent" }).lean<any>();
    expect(demotedPolicy.maxAutonomyLevel).toBe("recommend");
    expect(demotedPolicy.checkpoint).toBe("always");
    expect(demotedPolicy.mode).toBe("agent_checkpoint");
    expect(demotedPolicy.paused).toBe(true);

    const cleanPolicy = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: "ap-clerk" }).lean<any>();
    expect(cleanPolicy.paused).toBe(false);
    expect(cleanPolicy.mode).toBe("agent_auto");

    const demoteAlert = await AiAttentionItem.findOne({
      tenantId: T,
      workflowId: "expense-agent",
      kind: "anomaly",
      severity: "critical",
      state: "open",
    }).lean();
    expect(demoteAlert).toBeTruthy();
  });

  it("EXP-HIL-003 / EXP-AT-006: Rapid zero-edit bulk approvals (10 large bills < 30s / <3s avg) flag rubber-stamping without false-positiving deliberate reviews", async () => {
    const cust = await Customer.create({
      tenantId: T,
      createdBy: ADMIN_U.id,
      header: { name: "Deliberate Cust", is_company: true },
      contact_details: { email: "cust@batch6e.test" },
    });

    const slowIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await propose({
        tenantId: T,
        agentId: "ar-collector",
        kind: "message_draft",
        requestedBy: PERSON_A.id,
        subject: { type: "Customer", id: String(cust._id), label: `Reminder Slow ${i}` },
        amountMinor: 100_000,
        params: { channel: "email", to: "cust@batch6e.test", body: `Slow draft ${i}` },
        preview: { summary: `Send slow draft ${i}`, reason: "Test slow review" },
      });
      slowIds.push(String(p.proposal._id));
    }

    const fastIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const p = await propose({
        tenantId: T,
        agentId: "ar-collector",
        kind: "message_draft",
        requestedBy: PERSON_A.id,
        subject: { type: "Customer", id: String(cust._id), label: `High Bill Fast ${i}` },
        amountMinor: 12_000_000, // ₹1,20,000 each (> ₹1,00,000 per EXP-AT-006)
        params: { channel: "email", to: "cust@batch6e.test", body: `Fast draft ${i}` },
        preview: { summary: `Approve fast item ${i}`, reason: "Test rapid rubber-stamp" },
      });
      fastIds.push(String(p.proposal._id));
    }

    // Person B performs deliberate review (20,000 ms for 5 items = 4,000 ms avg >= 3,000 ms)
    setSessionUser(PERSON_B);
    const slowRes = await bulkDecidePost(
      makeReq("/api/v2/proposals/bulk-decide", "POST", {
        ids: slowIds,
        decision: "approve",
        reviewMs: 20_000,
      }),
    );
    expect(slowRes.status).toBe(200);
    const slowJson = await slowRes.json();
    expect(slowJson.succeeded).toBe(5);
    expect(slowJson.rubberStampFlagged).toBe(false);
    expect(await AiAttentionItem.countDocuments({ tenantId: T, kind: "anomaly" })).toBe(0);

    // Person B then rubber-stamps 10 large bills in 25,000 ms total (`2,500 ms` avg < 3,000 ms, 0 edits)
    const fastRes = await bulkDecidePost(
      makeReq("/api/v2/proposals/bulk-decide", "POST", {
        ids: fastIds,
        decision: "approve",
        reviewMs: 25_000,
      }),
    );
    expect(fastRes.status).toBe(200);
    const fastJson = await fastRes.json();
    expect(fastJson.succeeded).toBe(10);
    expect(fastJson.rubberStampFlagged).toBe(true);
    expect(fastJson.rubberStampItemId).toBeTruthy();

    const flagItem = await AiAttentionItem.findById(fastJson.rubberStampItemId).lean<any>();
    expect(flagItem.kind).toBe("anomaly");
    expect(flagItem.severity).toBe("warn");
    expect(flagItem.what).toContain("Fast bulk approval detected");
  });
});

