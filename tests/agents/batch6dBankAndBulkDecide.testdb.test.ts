import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import BankingRule from "@/models/finance/BankingRule";
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import User from "@/models/auth/User";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiToolCall from "@/models/ai/AiToolCall";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { seedStage6DefaultPolicies, undoAction } from "@/lib/agents/autonomy";
import { processBankStatementWithMatcher, runBankMatcherGtBEval } from "@/lib/agents/bankMatcher";
import { runMockedFinanceEvalSuites } from "@/lib/agents/evalSets";
import { decideProposal, propose } from "@/lib/agents/proposals";
import { POST as bulkDecidePost } from "@/app/api/v2/proposals/bulk-decide/route";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6d";

describe("Batch 6D Bank Matcher GT-B Eval (pure)", () => {
  it("achieves >= 95% on GT-B deterministic benchmark with 0 cross-partner auto-matches", () => {
    const res = runBankMatcherGtBEval();
    expect(res.failures).toEqual([]);
    expect(res.total).toBeGreaterThanOrEqual(20);
    expect(res.score).toBeGreaterThanOrEqual(0.95);
    expect(res.crossPartnerAutoMatches).toBe(0);

    const evalReport = runMockedFinanceEvalSuites(["EVAL-bank-matcher"]);
    expect(evalReport["EVAL-bank-matcher"].passed).toBe(true);
    expect(evalReport["EVAL-bank-matcher"].score).toBeGreaterThanOrEqual(0.95);
  });
});

describe.skipIf(!runDb)("Batch 6D Bank Reconciler & Bulk Decide DB Integration (27183)", () => {
  let bankAcctId: string;
  let salesAcctId: string;
  let bankFeeAcctId: string;
  let adminUserId: string;
  let financeUserId: string;
  let hrUserId: string;
  let partnerAId: string;
  let partnerBId: string;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Account.init(),
      BankingRule.init(),
      BankStatement.init(),
      JournalEntry.init(),
      Customer.init(),
      User.init(),
      AiWorkflowPolicy.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiToolCall.init(),
      DocumentAudit.init(),
    ]);
  });

  beforeEach(async () => {
    vi.mocked(auth).mockReset();
    await Promise.all([
      Account.deleteMany({ tenantId: T }),
      BankingRule.deleteMany({ tenantId: T }),
      BankStatement.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      Customer.deleteMany({ tenantId: T }),
      User.deleteMany({ tenantId: T }),
      AiWorkflowPolicy.deleteMany({ tenantId: T }),
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiToolCall.deleteMany({ tenantId: T }),
      mongoose.connection.collection("doc_audits").deleteMany({ tenantId: T }),
      mongoose.connection.collection("audit_chain_heads").deleteMany({ _id: T as any }),
    ]);

    const mkAcct = async (accountName: string, accountClass: string) =>
      String((await Account.create({ tenantId: T, accountName, accountClass }))._id);
    bankAcctId = await mkAcct("HDFC Operating Bank 6D", "bank");
    salesAcctId = await mkAcct("Trade Sales 6D", "revenue");
    bankFeeAcctId = await mkAcct("Bank Charges 6D", "finance_cost");

    const mkUser = async (email: string, role: string, name: string) =>
      String((await User.create({ tenantId: T, name, email, password: "Password1!", phone: "9000000001", role, status: "active" }))._id);
    adminUserId = await mkUser("admin6d@aupulens.test", "admin", "Admin 6D");
    financeUserId = await mkUser("fin6d@aupulens.test", "finance", "Finance 6D");
    hrUserId = await mkUser("hr6d@aupulens.test", "hr", "HR 6D");

    const custA = await Customer.create({ tenantId: T, createdBy: adminUserId, header: { name: "Alpha Steels Pvt Ltd", displayName: "Alpha Steels Pvt Ltd", companyName: "Alpha Steels Pvt Ltd" } });
    const custB = await Customer.create({ tenantId: T, createdBy: adminUserId, header: { name: "Beta Plastics LLP", displayName: "Beta Plastics LLP", companyName: "Beta Plastics LLP" } });
    partnerAId = String(custA._id);
    partnerBId = String(custB._id);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("EXP-AT-003 + AIN-02: runs shadow-first, BankingRules zero-LLM, auto-matches 1:1 + M:1 within cap, blocks cross-partner, supports checkpoint & Undo", async () => {
    await BankingRule.create({
      tenantId: T,
      ruleName: "HDFC SMS Charges 6D",
      applyTo: "withdrawals",
      transactionHandling: "recognized",
      criteriaMatch: "any",
      criteria: [{ field: "description", operator: "contains", value: "SMS ALERT" }],
      recordAs: "expense",
      accountId: bankFeeAcctId,
      createdBy: adminUserId,
    });

    // JE1: 1-to-1 exact NEFT ₹12,000 for Alpha Steels
    const jeExact = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date("2026-10-05"), ref: "HDFC991001" },
      lineIds: [
        { accountId: bankAcctId, debit: 12000, credit: 0, label: "Receipt HDFC991001" },
        { accountId: salesAcctId, partnerId: partnerAId, debit: 0, credit: 12000, label: "Sales Alpha" },
      ],
    });
    // JE2a + JE2b: 2-to-1 batch ₹18,500 + ₹6,500 = ₹25,000 for Alpha Steels
    const jeBatch1 = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date("2026-10-06"), ref: "INV-201" },
      lineIds: [
        { accountId: bankAcctId, debit: 18500, credit: 0, label: "Batch inv 201" },
        { accountId: salesAcctId, partnerId: partnerAId, debit: 0, credit: 18500, label: "Sales Alpha 201" },
      ],
    });
    const jeBatch2 = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date("2026-10-06"), ref: "INV-202" },
      lineIds: [
        { accountId: bankAcctId, debit: 6500, credit: 0, label: "Batch inv 202" },
        { accountId: salesAcctId, partnerId: partnerAId, debit: 0, credit: 6500, label: "Sales Alpha 202" },
      ],
    });
    // JE3: Cross-partner trap — ₹15,000 belongs to Partner A on ledger, while statement line is Partner B
    await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date("2026-10-07"), ref: "TRAP-15K" },
      lineIds: [
        { accountId: bankAcctId, debit: 15000, credit: 0, label: "Trap 15k Alpha" },
        { accountId: salesAcctId, partnerId: partnerAId, debit: 0, credit: 15000, label: "Alpha only" },
      ],
    });
    // JE4: Above default ₹50,000 cap (₹75,000) -> must create checkpoint instead of auto-posting
    const jeHigh = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      header: { journalType: "bank", date: new Date("2026-10-08"), ref: "BIG-75000" },
      lineIds: [
        { accountId: bankAcctId, debit: 75000, credit: 0, label: "High value receipt BIG-75000" },
        { accountId: salesAcctId, partnerId: partnerAId, debit: 0, credit: 75000, label: "Sales Alpha High" },
      ],
    });

    const stmt = await BankStatement.create({
      tenantId: T,
      header: { name: "OCT-2026-HDFC", journalId: bankAcctId, date: new Date("2026-10-10"), balance_start: 0, balance_end_real: 126410 },
      lineIds: [
        { date: new Date("2026-10-05"), payment_ref: "NEFT/HDFC991001/ALPHA STEELS", amount: 12000, partnerId: partnerAId },
        { date: new Date("2026-10-06"), payment_ref: "RTGS CONSOLIDATED ALPHA", amount: 25000, partnerId: partnerAId },
        { date: new Date("2026-10-07"), payment_ref: "HDFC SMS ALERT CHARGE", amount: -590 },
        { date: new Date("2026-10-07"), payment_ref: "NEFT/BETA PLASTICS LLP", amount: 15000, partnerId: partnerBId },
        { date: new Date("2026-10-08"), payment_ref: "RTGS BIG-75000 ALPHA", amount: 75000, partnerId: partnerAId },
      ],
      status: "draft",
    });

    // 1. Default D42h off -> shadow mode evaluates accurately with zero ledger/statement mutations
    const shadowRes = await processBankStatementWithMatcher({ tenantId: T, statementId: String(stmt._id) });
    expect(shadowRes.shadowMode).toBe(true);
    expect(shadowRes.autoReconciled).toBe(0);
    expect(shadowRes.crossPartnerBlocked).toBe(1);
    const reloadedShadow = await BankStatement.findById(stmt._id).lean();
    expect(reloadedShadow!.lineIds.every((l) => l.isReconciled === false)).toBe(true);

    // 2. Enable D42h execute on bank-matcher (with default ₹50k cap) for test tenant
    await seedStage6DefaultPolicies(T);
    await AiWorkflowPolicy.updateOne(
      { tenantId: T, workflowId: "bank-matcher" },
      { $set: { killSwitchEnabled: true, maxAutonomyLevel: "execute", valueCapMinor: 5_000_000, autoPostSchedules: true } },
    );
    await AiWorkflowPolicy.updateOne(
      { tenantId: T, workflowId: "bank-matcher:finance.bank_match:reconcile" },
      { $set: { accountableOwnerId: adminUserId } },
      { upsert: true },
    );

    const execRes = await processBankStatementWithMatcher({ tenantId: T, statementId: String(stmt._id), shadowMode: false, actingUserId: adminUserId });
    expect(execRes.shadowMode).toBe(false);
    // Exact 1:1 (12k) + M:1 batch (25k) + BankingRule (-590) auto-reconciled = 3!
    expect(execRes.autoReconciled).toBe(3);
    expect(execRes.crossPartnerBlocked).toBe(1);
    expect(execRes.attentions).toBe(1);
    expect(execRes.checkpoints).toBe(1);

    const afterStmt = await BankStatement.findById(stmt._id).lean();
    expect(afterStmt!.lineIds[0].isReconciled).toBe(true); // 1:1
    expect(afterStmt!.lineIds[1].isReconciled).toBe(true); // 2:1 batch
    expect(afterStmt!.lineIds[2].isReconciled).toBe(true); // BankingRule zero-LLM fee
    expect(afterStmt!.lineIds[3].isReconciled).toBe(false); // Cross-partner NEVER auto-matched!
    expect(afterStmt!.lineIds[4].isReconciled).toBe(false); // Above ₹50k cap -> checkpoint

    // Verify M:1 reconciled BOTH journal entries
    const [b1, b2, highAfter] = await Promise.all([
      JournalEntry.findById(jeBatch1._id).lean(),
      JournalEntry.findById(jeBatch2._id).lean(),
      JournalEntry.findById(jeHigh._id).lean(),
    ]);
    expect(b1!.lineIds[0].reconciled).toBe(true);
    expect(b2!.lineIds[0].reconciled).toBe(true);
    expect(highAfter!.lineIds[0].reconciled).toBe(false);

    // AC-UPG-007 dual tool-name alias logging
    const toolCalls = await AiToolCall.find({ tenantId: T, invokedTool: "bank.match" }).lean();
    expect(toolCalls.length).toBeGreaterThanOrEqual(3);
    expect(toolCalls.every((c) => c.invokedTool === "bank.match" && c.canonicalTool === "reconcile_transaction" && c.toolName === "reconcile_transaction")).toBe(true);

    // Approve the ₹75k checkpoint -> atomically reconciles in 1 transaction under finance approver
    const highLineResult = execRes.lines.find((l) => l.amountMinor === 7_500_000)!;
    expect(highLineResult.proposalId).toBeTruthy();
    await decideProposal({
      tenantId: T,
      proposalId: highLineResult.proposalId!,
      decision: "approve",
      actor: { kind: "user", id: financeUserId, role: "finance", name: "Finance 6D" },
    });
    const highAfterApprove = await JournalEntry.findById(jeHigh._id).lean();
    expect(highAfterApprove!.lineIds[0].reconciled).toBe(true);

    // W7 / X-01 Undo on autonomous 1:1 match clears both statement & journal reconciled flags cleanly
    const exactLineResult = execRes.lines.find((l) => l.amountMinor === 1_200_000)!;
    await undoAction({
      tenantId: T,
      auditId: exactLineResult.auditId!,
      actor: { kind: "user", id: financeUserId, role: "finance", name: "Finance 6D" },
      reasonCode: "wrong_account",
      note: "Unmatch for manual split check",
    });
    const [stmtAfterUndo, jeAfterUndo, undoAudit] = await Promise.all([
      BankStatement.findById(stmt._id).lean(),
      JournalEntry.findById(jeExact._id).lean(),
      DocumentAudit.findOne({ tenantId: T, undoOf: new mongoose.Types.ObjectId(exactLineResult.auditId!) }).lean(),
    ]);
    expect(stmtAfterUndo!.lineIds[0].isReconciled).toBe(false);
    expect(jeAfterUndo!.lineIds[0].reconciled).toBe(false);
    expect(undoAudit?.action).toBe("unmatch");
  });

  it("POST /api/v2/proposals/bulk-decide enforces <= 200 cap, per-item SoD, and RBAC", async () => {
    // 1. Refuse > 200 ids with 422
    vi.mocked(auth).mockResolvedValue({ user: { id: financeUserId, tenantId: T, role: "finance", name: "Finance 6D" } } as any);
    const overIds = Array.from({ length: 201 }, () => new mongoose.Types.ObjectId().toString());
    const overRes = await bulkDecidePost(
      makeRequest("http://localhost/api/v2/proposals/bulk-decide", {
        method: "POST",
        body: JSON.stringify({ ids: overIds, decision: "approve" }),
      }) as any,
    );
    expect(overRes.status).toBe(422);

    // 2. Seed 2 agent message proposals + 1 proposal requested BY financeUserId (SoD trap!)
    const { proposal: p1 } = await propose({
      tenantId: T,
      agentId: "ar-collector",
      kind: "message_draft",
      params: { channel: "email", to: "a@alpha.in", body: "Gentle reminder 1" },
      subject: { type: "sales.invoice", id: "inv1", label: "INV-1" },
      preview: { summary: "Reminder 1" },
    });
    const { proposal: p2 } = await propose({
      tenantId: T,
      agentId: "ar-collector",
      kind: "message_draft",
      params: { channel: "email", to: "b@beta.in", body: "Gentle reminder 2" },
      subject: { type: "sales.invoice", id: "inv2", label: "INV-2" },
      preview: { summary: "Reminder 2" },
    });
    const { proposal: pSelf } = await propose({
      tenantId: T,
      agentId: "ar-collector",
      requestedBy: financeUserId,
      kind: "message_draft",
      params: { channel: "email", to: "c@gamma.in", body: "Self requested" },
      subject: { type: "sales.invoice", id: "inv3", label: "INV-3" },
      preview: { summary: "Self-requested reminder" },
    });

    // HR user cannot bulk-approve Finance proposals
    vi.mocked(auth).mockResolvedValue({ user: { id: hrUserId, tenantId: T, role: "hr", name: "HR 6D" } } as any);
    const hrRes = await bulkDecidePost(
      makeRequest("http://localhost/api/v2/proposals/bulk-decide", {
        method: "POST",
        body: JSON.stringify({ ids: [String(p1._id)], decision: "approve" }),
      }) as any,
    );
    expect(hrRes.status).toBe(200);
    const hrJson = await hrRes.json();
    expect(hrJson.succeeded).toBe(0);
    expect(hrJson.failed).toBe(1);
    expect(hrJson.results[0].code).toBe("FORBIDDEN");

    // Finance user approves p1 + p2 cleanly while pSelf fails SoD (403 SOD_VIOLATION)
    vi.mocked(auth).mockResolvedValue({ user: { id: financeUserId, tenantId: T, role: "finance", name: "Finance 6D" } } as any);
    const bulkRes = await bulkDecidePost(
      makeRequest("http://localhost/api/v2/proposals/bulk-decide", {
        method: "POST",
        body: JSON.stringify({ ids: [String(p1._id), String(p2._id), String(pSelf._id)], decision: "approve", humanReviewMs: 6000 }),
      }) as any,
    );
    expect(bulkRes.status).toBe(200);
    const bulkJson = await bulkRes.json();
    expect(bulkJson.total).toBe(3);
    expect(bulkJson.succeeded).toBe(2);
    expect(bulkJson.failed).toBe(1);
    expect(bulkJson.results.find((r: any) => r.proposalId === String(pSelf._id))).toMatchObject({ ok: false, status: 403, code: "SOD_VIOLATION" });

    const updatedP1 = await AiActionProposal.findById(p1._id).lean();
    expect(updatedP1?.status).toBe("executed");
    expect(updatedP1?.humanReviewMs).toBe(2000);
  });
});
