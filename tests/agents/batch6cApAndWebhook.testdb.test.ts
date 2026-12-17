/**
 * Stage 6 Batch 6C acceptance & integration suite:
 * - AGT-03: 100-case mocked AP eval >= 90% accuracy & <= 0.5% false auto-approve
 * - S6-EXP-05 (D49): Teach Mode 5-edit promotion -> admin PostingRule approval
 * - EXP-AT-008: First-time bill approved with "Do this automatically next time" -> 2nd bill auto-posts
 * - EXP-AT-001: 17 known-pattern + 3 first-time overnight bills -> 17 in Digest (Undo), 3 in Inbox
 * - EXP-AT-007: Capital purchase bill raises Fixed Assets work item naming ap-clerk & fixed-assets-agent
 * - S6-EXP-01: Signed email-bills webhook HMAC verification + <60s intake & dedupe
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import Vendor from "@/models/admin/Vendor";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import PostingRule from "@/models/finance/PostingRule";
import CodingMemory from "@/models/ai/CodingMemory";
import AiEvent from "@/models/ai/AiEvent";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { recordCodingDecision, TEACH_MODE_MIN_EDITS } from "@/lib/agents/codingMemory";
import { processIncomingBill, runApClerk100Eval } from "@/lib/agents/apClerk";
import { buildFinanceDigest } from "@/lib/agents/digest";
import { updatePolicy } from "@/lib/agents/autonomy";
import { POST as decideRoute } from "@/app/api/v2/proposals/[id]/decide/route";
import { POST as emailWebhookRoute } from "@/app/api/integrations/email-bills/webhook/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6c";
const oid = () => new mongoose.Types.ObjectId();
const ARJUN = { id: oid().toString(), tenantId: T, role: "finance", name: "Arjun", email: "arjun@example.test" };
const KAVYA = { id: oid().toString(), tenantId: T, role: "admin", name: "Kavya", email: "kavya@example.test" };

function req(url: string, body: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

function signedWebhookReq(payload: unknown, secret: string, badSig = false) {
  const raw = JSON.stringify(payload);
  const sig = badSig ? "deadbeef".repeat(8) : crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return new NextRequest("http://localhost:3000/api/integrations/email-bills/webhook", {
    method: "POST",
    body: raw,
    headers: { "content-type": "application/json", "x-aupulens-signature": sig },
  });
}

describe("Batch 6C AP Clerk 100-Case Mocked Eval (pure)", () => {
  it("AGT-03: achieves >= 90% account accuracy, >= 95% capital detection, and <= 0.5% false auto-approve across 100 cases", () => {
    const evalOut = runApClerk100Eval();
    expect(evalOut.totalCases).toBe(100);
    expect(evalOut.accountAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(evalOut.capitalAccuracy).toBeGreaterThanOrEqual(0.95);
    expect(evalOut.falseAutoApproveRate).toBeLessThanOrEqual(0.005);
    expect(evalOut.passed).toBe(true);
  });
});

describe.skipIf(!runDb)("Batch 6C DB Integration (27183 replica set)", () => {
  const prevSecret = process.env.EMAIL_BILLS_WEBHOOK_SECRET;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      Counter.init(),
      Vendor.init(),
      User.init(),
      Organization.init(),
      Invoice.init(),
      JournalEntry.init(),
      PostingRule.init(),
      CodingMemory.init(),
      AiEvent.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiWorkflowPolicy.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    process.env.EMAIL_BILLS_WEBHOOK_SECRET = "batch6c-webhook-test-secret";
    const q = { tenantId: T };
    await Promise.all([
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      Counter.deleteMany(q),
      Vendor.deleteMany(q),
      User.deleteMany(q),
      Organization.deleteMany({ subdomain: T }),
      Invoice.deleteMany(q),
      JournalEntry.deleteMany(q),
      PostingRule.deleteMany(q),
      CodingMemory.deleteMany(q),
      AiEvent.deleteMany(q),
      AiActionProposal.deleteMany(q),
      AiAttentionItem.deleteMany(q),
      AiWorkflowPolicy.deleteMany(q),
    ]);
    await mongoose.connection.collection("doc_audits").deleteMany(q);

    await Organization.create({ name: "Kaveri AP", subdomain: T, ownerUserId: KAVYA.id, isActive: true, settings: { ledger: { v2: { reports: true } } } });
    await User.create({ _id: KAVYA.id, tenantId: T, email: KAVYA.email, name: KAVYA.name, role: "admin", password: "TestPassword@123", phone: "9876543210", isActive: true });
    await applyStartingChart({ tenantId: T, createdBy: KAVYA.id, rows: inStartingChart(["ind-as"]) });
    await Account.create({ tenantId: T, code: "619810", name: "Office Rent", accountClass: "other_expense" });
    await Account.create({ tenantId: T, code: "619820", name: "Office Stationery", accountClass: "other_expense" });
    await Account.create({ tenantId: T, code: "619830", name: "Cloud & SaaS Software", accountClass: "other_expense" });
    await Account.create({ tenantId: T, code: "120910", name: "Plant & Machinery Asset", accountClass: "ppe" });
  });

  afterAll(async () => {
    process.env.EMAIL_BILLS_WEBHOOK_SECRET = prevSecret;
    await mongoose.connection.dropDatabase();
  });

  it("S6-EXP-05 (D49): promotes CodingMemory to a PostingRule suggestion after 5 consistent overrides", async () => {
    const stationery = (await Account.findOne({ tenantId: T, code: "619820" }))!;
    let rulePropId: string | undefined;

    for (let i = 1; i <= TEACH_MODE_MIN_EDITS; i += 1) {
      const r = await recordCodingDecision({
        tenantId: T,
        partnerKey: "name:apex stationery",
        partnerLabel: "Apex Stationery",
        description: "A4 paper & printer toner pack",
        accountId: String(stationery._id),
        accountCode: "619820",
        accountName: "Office Stationery",
        isEdit: true,
      });
      if (i < 5) expect(r.ruleSuggestionProposalId).toBeUndefined();
      else rulePropId = r.ruleSuggestionProposalId;
    }

    expect(rulePropId).toBeTruthy();

    // Non-admin finance user cannot promote posting rules (D43f)
    vi.mocked(auth).mockResolvedValue({ user: ARJUN } as any);
    const forbidden = await decideRoute(req(`/api/v2/proposals/${rulePropId}/decide`, { decision: "approve" }), { params: Promise.resolve({ id: rulePropId! }) });
    expect(forbidden.status).toBe(403);

    // Controller/admin approves cleanly -> active PostingRule created
    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    const approved = await decideRoute(req(`/api/v2/proposals/${rulePropId}/decide`, { decision: "approve" }), { params: Promise.resolve({ id: rulePropId! }) });
    expect(approved.status).toBe(200);
    expect(await PostingRule.countDocuments({ tenantId: T, eventType: "purchase.bill.posted", active: true })).toBe(1);
    const mem = await CodingMemory.findOne({ tenantId: T, partnerKey: "name:apex stationery", descriptionHash: { $ne: "*" } }).lean();
    expect(mem?.autoApprovePattern).toBe(true);
    expect(mem?.promotedPostingRuleId).toBeTruthy();
  });

  it("EXP-AT-008 + EXP-AT-007: remember-pattern approval automates 2nd bill, and capital bill hands off to fixed-assets-agent", async () => {
    await updatePolicy(T, "ap-clerk", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, { kind: "user", id: KAVYA.id, role: "admin" });
    const stationery = (await Account.findOne({ tenantId: T, code: "619820" }))!;

    // First bill from new vendor lands at checkpoint
    const first = await processIncomingBill(T, {
      billNumber: "APX-101",
      vendorName: "Apex Stationery",
      lines: [{ description: "Printer paper carton", amountUntaxedMinor: 400_000 }],
    });
    expect(first.mode).toBe("checkpoint");

    // Arjun checks "Do this automatically next time" and re-codes to Office Stationery
    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    const dec = await decideRoute(
      req(`/api/v2/proposals/${first.proposalId}/decide`, {
        decision: "approve",
        edits: { accountId: String(stationery._id) },
        rememberPattern: true,
      }),
      { params: Promise.resolve({ id: first.proposalId! }) },
    );
    expect(dec.status).toBe(200);

    // 2nd bill from Apex Stationery posts autonomously using learned account!
    const second = await processIncomingBill(T, {
      billNumber: "APX-102",
      vendorName: "Apex Stationery",
      lines: [{ description: "Printer paper carton", amountUntaxedMinor: 450_000 }],
    });
    expect(second.mode).toBe("autonomous");
    expect(second.matchedMemory).toBe(true);
    expect(second.postingPreview[0].accountCode).toBe("619820");

    // EXP-AT-007: Capital purchase hands off explicitly to fixed-assets-agent citing both agents
    const cap = await processIncomingBill(T, {
      billNumber: "MAC-901",
      vendorName: "Precision Tools India",
      lines: [{ description: "CNC lathe spindle machinery assembly", amountUntaxedMinor: 4_500_000 }],
    });
    expect(cap.capitalPurchase).toBe(true);
    expect(cap.mode).toBe("checkpoint");
    const handoffItem = await AiAttentionItem.findById(cap.capitalHandoffItemId).lean();
    expect(handoffItem?.workflowId).toBe("fixed-assets-agent");
    expect(handoffItem?.why).toContain("ap-clerk");
    expect(handoffItem?.why).toContain("fixed-assets-agent");
  });

  it("EXP-AT-001 + S6-EXP-01: 17 known + 3 new overnight bills split cleanly across Digest/Inbox and signed email webhook validates HMAC", async () => {
    await updatePolicy(T, "ap-clerk", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, { kind: "user", id: KAVYA.id, role: "admin" });
    const saasAcct = (await Account.findOne({ tenantId: T, code: "619830" }))!;

    // Train 17 known vendor patterns
    for (let i = 1; i <= 17; i += 1) {
      await recordCodingDecision({
        tenantId: T,
        partnerKey: `name:known vendor ${i}`,
        partnerLabel: `Known Vendor ${i}`,
        description: "Monthly cloud hosting",
        accountId: String(saasAcct._id),
        accountCode: "619830",
        accountName: "Cloud & SaaS Software",
        rememberPattern: true,
      });
      const r = await processIncomingBill(T, {
        billNumber: `KV-${i}`,
        vendorName: `Known Vendor ${i}`,
        lines: [{ description: "Monthly cloud hosting", amountUntaxedMinor: 1_000_000 }],
      });
      expect(r.mode).toBe("autonomous");
    }

    // 3 first-time vendors arrive overnight
    for (let j = 1; j <= 3; j += 1) {
      const r = await processIncomingBill(T, {
        billNumber: `NEW-${j}`,
        vendorName: `First Time Supplier ${j}`,
        lines: [{ description: "Consulting work", amountUntaxedMinor: 1_200_000 }],
      });
      expect(r.mode).toBe("checkpoint");
    }

    const digest = await buildFinanceDigest(T);
    expect(digest.doneCount).toBe(17);
    expect(digest.needYouCount).toBe(3);
    expect(digest.doneWithoutYou.every((d) => d.canUndo)).toBe(true);

    // S6-EXP-01: Invalid webhook signature -> 401 zero writes
    const badRes = await emailWebhookRoute(signedWebhookReq({ to: `bills+${T}@aupulens.tech`, messageId: "msg-bad", billNumber: "EML-1", vendorName: "Bad", lines: [{ description: "SaaS", amountUntaxedMinor: 100_000 }] }, process.env.EMAIL_BILLS_WEBHOOK_SECRET!, true));
    expect(badRes.status).toBe(401);

    // Valid HMAC signature -> <60s immediate inbox proposal + deduped retry
    const t0 = Date.now();
    const okPayload = {
      to: `bills+${T}@aupulens.tech`,
      messageId: "msg-valid-1",
      billNumber: "EML-2026-1",
      vendorName: "Fresh Email Supplier",
      text: "Annual domain renewal ₹15,000",
    };
    const okRes = await emailWebhookRoute(signedWebhookReq(okPayload, process.env.EMAIL_BILLS_WEBHOOK_SECRET!));
    expect(okRes.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(60_000);
    const okBody = await okRes.json();
    expect(okBody.mode).toBe("checkpoint");
    expect(okBody.proposalId).toBeTruthy();

    const dupRes = await emailWebhookRoute(signedWebhookReq(okPayload, process.env.EMAIL_BILLS_WEBHOOK_SECRET!));
    expect((await dupRes.json()).deduped).toBe(true);
  });

  it("enforces GSTIN checksum (AG-04 / GT-AI-P01) and ap-clerk kill switch (Batch A)", async () => {
    const mongoose = (await import("mongoose")).default;
    const Account = (await import("@/models/finance/Account")).default;
    const JournalEntry = (await import("@/models/finance/JournalEntry")).default;
    const AiActionProposal = (await import("@/models/ai/AiActionProposal")).default;
    const AiWorkflowPolicy = (await import("@/models/ai/AiWorkflowPolicy")).default;
    const { processIncomingBill } = await import("@/lib/agents/apClerk");
    const { updatePolicy } = await import("@/lib/agents/autonomy");

    const adminActor = { kind: "user" as const, id: "u-admin", role: "admin", name: "Admin" };
    const tenantAp = "t-ap-batcha-" + new mongoose.Types.ObjectId().toString();
    await Account.create([
      { tenantId: tenantAp, code: "610100", name: "Cloud Hosting", accountClass: "other_expense" },
      { tenantId: tenantAp, code: "210100", name: "Accounts Payable", accountClass: "trade_payable" },
      { tenantId: tenantAp, code: "130100", name: "Input IGST", accountClass: "tax_input", type: "gst_input" },
    ]);

    await AiWorkflowPolicy.findOneAndUpdate(
      { tenantId: tenantAp, workflowId: "AI-03" },
      { $set: { enabled: true, maxAutonomyLevel: "execute", valueCapMinor: 5_000_000 } },
      { upsert: true },
    );
    await updatePolicy(tenantAp, "ap-clerk", { maxAutonomyLevel: "execute", enabled: true }, adminActor);

    // Invalid 15th-char GSTIN checksum must stay flagged checkpoint and never post a journal
    const badRes = await processIncomingBill(tenantAp, {
      billNumber: "BILL-GST-BAD-01",
      vendorName: "Invalid Checksum Vendors",
      vendorGstin: "27AAACS1234A1Z5",
      lines: [{ description: "Monthly cloud", amountUntaxedMinor: 100_000, gstMinor: 18_000 }],
    });
    expect(badRes.mode).toBe("checkpoint");
    expect(await JournalEntry.countDocuments({ tenantId: tenantAp })).toBe(0);
    const badProp = await AiActionProposal.findById(badRes.proposalId).lean();
    expect(String(badProp?.preview?.reason ?? "") + JSON.stringify(badProp?.params ?? {})).toMatch(/checksum|GSTIN/i);

    // Valid GSTIN checksum + autonomy killSwitchEnabled:false falls back to checkpoint; enabled:false blocks with AGENT_DISABLED (423)
    await updatePolicy(tenantAp, "ap-clerk", { killSwitchEnabled: false, enabled: true }, adminActor);
    const softStoppedRes = await processIncomingBill(tenantAp, {
      billNumber: "BILL-KILL-01",
      vendorName: "Fresh Checksum Vendor",
      vendorGstin: "27AAACS1234A1Z2",
      lines: [{ description: "Monthly cloud", amountUntaxedMinor: 100_000, gstMinor: 18_000 }],
    });
    expect(softStoppedRes.mode).toBe("checkpoint");
    expect(await JournalEntry.countDocuments({ tenantId: tenantAp })).toBe(0);
    const killedProp = await AiActionProposal.findById(softStoppedRes.proposalId).lean();
    expect(String(killedProp?.preview?.reason ?? "")).not.toMatch(/checksum/i);

    await updatePolicy(tenantAp, "ap-clerk", { enabled: false }, adminActor);
    await expect(
      processIncomingBill(tenantAp, {
        billNumber: "BILL-KILL-02",
        vendorName: "Fresh Checksum Vendor",
        vendorGstin: "27AAACS1234A1Z2",
        lines: [{ description: "Monthly cloud", amountUntaxedMinor: 100_000, gstMinor: 18_000 }],
      }),
    ).rejects.toMatchObject({ code: "AGENT_DISABLED", status: 423 });
  });
});
