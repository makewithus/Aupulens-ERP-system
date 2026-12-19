/**
 * Stage 6 Batch 6B verification suite:
 * - EXP-AT-002 / AGT-05 / X-03: Record-anything sentence parser, TDS 194I check, preview === posted lines,
 *   checkpoint proposal when D42h opt-in off, and autonomous posting when opted-in
 * - S6-EXP-04 / S6-EXP-06 / X-01: Morning brief digest ranked by money at risk DESC -> due date ASC,
 *   human-time telemetry (reviewMs, editCount), and safe SMTP digest formatting
 * - W7 / X-08 / GT-F: 1-click journal Undo (immutable reversal entry, zero deletes) + side-by-side correction proposal
 */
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
import JournalEntry from "@/models/finance/JournalEntry";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { sendDailyFinanceDigest } from "@/lib/agents/digest";
import { updatePolicy } from "@/lib/agents/autonomy";
import { propose } from "@/lib/agents/proposals";
import { POST as recordRoute } from "@/app/api/assist/record/route";
import { POST as decideRoute } from "@/app/api/v2/proposals/[id]/decide/route";
import { POST as undoRoute } from "@/app/api/v2/actions/[auditId]/undo/route";
import { POST as correctRoute } from "@/app/api/v2/actions/correct/route";
import { GET as digestRoute } from "@/app/api/v2/agents/digest/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-batch6b";
const oid = () => new mongoose.Types.ObjectId();
const ARJUN = { id: oid().toString(), tenantId: T, role: "finance", name: "Arjun", email: "arjun@example.test" };
const KAVYA = { id: oid().toString(), tenantId: T, role: "admin", name: "Kavya", email: "kavya@example.test" };

function req(url: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

describe.skipIf(!runDb)("Batch 6B DB Integration (27183 replica set)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      Counter.init(),
      Vendor.init(),
      User.init(),
      Organization.init(),
      JournalEntry.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiWorkflowPolicy.init(),
      DocumentAudit.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    const q = { tenantId: T };
    await Promise.all([
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      Counter.deleteMany(q),
      Vendor.deleteMany(q),
      User.deleteMany({ tenantId: T }),
      Organization.deleteMany({ subdomain: T }),
      JournalEntry.deleteMany(q),
      AiActionProposal.deleteMany(q),
      AiAttentionItem.deleteMany(q),
      AiWorkflowPolicy.deleteMany(q),
    ]);
    await mongoose.connection.collection("doc_audits").deleteMany(q);

    await Organization.create({ name: "Kaveri Finance", subdomain: T, ownerUserId: KAVYA.id, isActive: true, settings: { ledger: { v2: { reports: true } } } });
    await User.create({ _id: KAVYA.id, tenantId: T, email: KAVYA.email, name: KAVYA.name, role: "admin", password: "TestPassword@123", phone: "9876543210", isActive: true });
    await applyStartingChart({ tenantId: T, createdBy: KAVYA.id, rows: inStartingChart(["ind-as"]) });
    await Account.create({ tenantId: T, code: "619810", name: "Office Rent", accountClass: "other_expense" });
    await Vendor.create({ tenantId: T, name: "Sharma Properties", category: "facilities" });
    const [cashSeedAcct, bankSeedAcct, capSeedAcct] = await Promise.all([
      Account.findOne({ tenantId: T, accountClass: "cash" }).lean(),
      Account.findOne({ tenantId: T, accountClass: "bank" }).lean(),
      Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean(),
    ]);
    if (cashSeedAcct && bankSeedAcct && capSeedAcct) {
      await createPostedJournalEntry({
        tenantId: T,
        voucherType: "journal",
        origin: "opening_balance",
        header: { journalType: "opening", date: new Date("2026-04-01T06:00:00Z"), ref: "Seed opening cash" },
        lineIds: [
          { accountId: cashSeedAcct._id, debit: 500_000, credit: 0, label: "Opening cash" },
          { accountId: bankSeedAcct._id, debit: 500_000, credit: 0, label: "Opening bank" },
          { accountId: capSeedAcct._id, debit: 0, credit: 1_000_000, label: "Opening capital" },
        ],
        createdBy: KAVYA.id,
      }, null, { emitEvent: false });
    }
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("EXP-AT-002 + S6-EXP-06: Record box previews TDS 194I check cleanly, stages checkpoint, posts exact lines on approve, and logs review telemetry", async () => {
    vi.mocked(auth).mockResolvedValue({ user: ARJUN } as any);

    const prevRes = await recordRoute(
      req("/api/assist/record", "POST", {
        text: "Paid office rent ₹25,000 for December to Sharma Properties",
        mode: "preview",
      }),
    );
    expect(prevRes.status).toBe(200);
    const preview = await prevRes.json();
    expect(preview.knownPayee).toBe(true);
    expect(preview.balanced).toBe(true);
    expect(preview.amountMinor).toBe(2_500_000);
    expect(preview.taxCheck.tdsSection).toBe("194I");
    expect(preview.taxCheck.tdsDueMinor).toBe(0);
    expect(preview.taxCheck.tdsNote).toMatch(/not due/i);
    expect(await JournalEntry.countDocuments({ tenantId: T, "header.ref": { $ne: "Seed opening cash" } })).toBe(0);

    // D42h default off -> stages checkpoint proposal with identical preview lines
    const subRes = await recordRoute(
      req("/api/assist/record", "POST", {
        text: "Paid office rent ₹25,000 for December to Sharma Properties",
        mode: "submit",
      }),
    );
    expect(subRes.status).toBe(200);
    const staged = await subRes.json();
    expect(staged.mode).toBe("checkpoint");
    expect(staged.proposalId).toBeTruthy();

    // Kavya approves cleanly with human review timing telemetry (SoD respected: Arjun != Kavya)
    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    const decRes = await decideRoute(
      req(`/api/v2/proposals/${staged.proposalId}/decide`, "POST", { decision: "approve", reviewMs: 4200 }),
      { params: Promise.resolve({ id: staged.proposalId }) },
    );
    expect(decRes.status).toBe(200);
    const decBody = await decRes.json();
    expect(decBody.proposal.humanReviewMs).toBe(4200);
    expect(decBody.proposal.editCount).toBe(0);

    const posted = await JournalEntry.findOne({ tenantId: T, status: "posted", "header.ref": { $ne: "Seed opening cash" } }).lean<Record<string, any>>();
    expect(posted).toBeTruthy();
    const postedLines = (posted!.lineIds as any[]).map((l) => ({ dr: Math.round(l.debit * 100), cr: Math.round(l.credit * 100) }));
    const previewLines = (preview.lines as any[]).map((l) => ({ dr: l.debitMinor, cr: l.creditMinor }));
    expect(postedLines).toEqual(previewLines);
  });

  it("W7 + X-01 + S6-EXP-04: autonomous Record Box entry appears in Digest, supports 1-click reversal Undo, and ranks Digest items by money at risk", async () => {
    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    await updatePolicy(T, "expense-agent", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, { kind: "user", id: KAVYA.id, role: "admin" });

    vi.mocked(auth).mockResolvedValue({ user: ARJUN } as any);
    const autoRes = await recordRoute(
      req("/api/assist/record", "POST", {
        text: "Paid office rent ₹25,000 for December to Sharma Properties",
        mode: "submit",
        idempotencyKey: "rec-auto-1",
      }),
    );
    const autoBody = await autoRes.json();
    expect(autoBody.mode).toBe("autonomous");
    expect(autoBody.auditId).toBeTruthy();

    // Seed two ranked proposals (₹1,25,000 vs ₹5,000) for Digest ranking check
    await propose({
      tenantId: T,
      agentId: "expense-agent",
      kind: "schedule",
      params: { docType: "purchase.bill", docId: oid().toString(), fields: { note: "small" } },
      subject: { type: "purchase.bill", id: "b1", label: "Small Bill" },
      preview: { summary: "Small ₹5,000 bill", reason: "Check amount ranking" },
      amountMinor: 500_000,
    });
    await propose({
      tenantId: T,
      agentId: "expense-agent",
      kind: "schedule",
      params: { docType: "purchase.bill", docId: oid().toString(), fields: { note: "large" } },
      subject: { type: "purchase.bill", id: "b2", label: "Large Bill" },
      preview: { summary: "Large ₹1,25,000 bill", reason: "High exposure" },
      amountMinor: 12_500_000,
    });

    const digRes = await digestRoute(req("/api/v2/agents/digest"));
    const digBody = await digRes.json();
    expect(digBody.digest.doneCount).toBeGreaterThanOrEqual(1);
    expect(digBody.digest.needYouCount).toBe(2);
    expect(digBody.digest.needsYou[0].amountMinor).toBe(12_500_000);
    expect(digBody.digest.needsYou[1].amountMinor).toBe(500_000);
    expect(digBody.digest.doneWithoutYou[0].canUndo).toBe(true);

    // W7 1-click Undo creates an immutable reversal entry instead of deleting
    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    const undoRes = await undoRoute(
      req(`/api/v2/actions/${autoBody.auditId}/undo`, "POST", { reasonCode: "wrong_month" }),
      { params: Promise.resolve({ auditId: autoBody.auditId }) },
    );
    expect(undoRes.status).toBe(200);
    expect(await JournalEntry.countDocuments({ tenantId: T, "header.ref": { $ne: "Seed opening cash" } })).toBe(2); // original + reversal preserved
    expect((await JournalEntry.findById(autoBody.journalId).lean())?.isReversed).toBe(true);

    // Side-by-side correction proposal on an active posted journal creates reversal + replacement on approve
    const altExpense = await Account.create({ tenantId: T, code: "619820", name: "Software Subscription", accountClass: "other_expense" });
    const rentAcct = (await Account.findOne({ tenantId: T, code: "619810" }))!;
    const bankAcct = (await Account.findOne({ tenantId: T, accountClass: "bank" })) ?? (await Account.findOne({ tenantId: T, accountClass: "cash" }))!;
    const origJe = await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      origin: "manual",
      header: { date: new Date("2026-12-05T10:00:00Z"), journalType: "general", ref: "Orbit bill allocation" },
      lineIds: [
        { accountId: rentAcct._id, label: "Orbit", debit: 125000, credit: 0 },
        { accountId: bankAcct._id, label: "Bank", debit: 0, credit: 125000 },
      ],
      createdBy: ARJUN.id,
    });

    vi.mocked(auth).mockResolvedValue({ user: ARJUN } as any);
    const corrRes = await correctRoute(
      req("/api/v2/actions/correct", "POST", {
        journalId: String(origJe._id),
        instruction: "That ₹1,25,000 was Nexa software subscription, not Rent",
        replacementAccountId: String(altExpense._id),
      }),
    );
    expect(corrRes.status).toBe(200);
    const corrBody = await corrRes.json();
    expect(corrBody.reversalLines).toHaveLength(2);
    expect(corrBody.replacementLines[0].accountName).toMatch(/Software Subscription/);

    vi.mocked(auth).mockResolvedValue({ user: KAVYA } as any);
    const approveCorr = await decideRoute(
      req(`/api/v2/proposals/${corrBody.proposalId}/decide`, "POST", { decision: "approve", reviewMs: 3100 }),
      { params: Promise.resolve({ id: corrBody.proposalId }) },
    );
    expect(approveCorr.status).toBe(200);
    expect((await JournalEntry.findById(origJe._id).lean())?.isReversed).toBe(true);
    expect(await JournalEntry.countDocuments({ tenantId: T, "header.ref": { $ne: "Seed opening cash" } })).toBe(5); // 2 from undo test + orig + rev + replacement

    // Email digest sender builds ranked email payload without sending unless sendFn/SMTP configured
    const sent: any[] = [];
    const mailOut = await sendDailyFinanceDigest({
      tenantIds: [T],
      minAmountMinor: 10_000_000,
      sendFn: async (msg) => {
        sent.push(msg);
        return { success: true };
      },
    });
    expect(mailOut.digestsBuilt).toBe(1);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent[0].subject).toContain("Kaveri Finance");
  });

  it("enforces expense-agent kill switch and binds Party partnerId + tds_payable on vendor_bill (Batch A)", async () => {
    const mongoose = (await import("mongoose")).default;
    const Account = (await import("@/models/finance/Account")).default;
    const Party = (await import("@/models/shared/Party")).default;
    const JournalEntry = (await import("@/models/finance/JournalEntry")).default;
    const AiActionProposal = (await import("@/models/ai/AiActionProposal")).default;
    const AiWorkflowPolicy = (await import("@/models/ai/AiWorkflowPolicy")).default;
    const { recordTransactionIntent } = await import("@/lib/agents/recordBox");
    const { updatePolicy } = await import("@/lib/agents/autonomy");

    const adminActor = { kind: "user" as const, id: "u-admin", role: "admin", name: "Admin" };
    const tRec = "t-rec-batcha-" + new mongoose.Types.ObjectId().toString();
    await Account.create([
      { tenantId: tRec, code: "619910", name: "Office Rent", accountClass: "other_expense" },
      { tenantId: tRec, code: "111910", name: "HDFC Bank", accountClass: "bank" },
      { tenantId: tRec, code: "210910", name: "Trade Payables", accountClass: "trade_payable" },
      { tenantId: tRec, code: "130910", name: "Input GST", accountClass: "tax_input", type: "gst_input" },
      { tenantId: tRec, code: "220910", name: "TDS Payable", accountClass: "tax_output", type: "tds_payable" },
    ]);

    const party = await Party.create({
      tenantId: tRec,
      kind: "company",
      legalName: "Sharma Properties Pvt Ltd",
      displayName: "Sharma Properties",
      nameNorm: "sharma properties",
    });

    await AiWorkflowPolicy.findOneAndUpdate(
      { tenantId: tRec, workflowId: "AI-22" },
      { $set: { enabled: true, maxAutonomyLevel: "execute", valueCapMinor: 10_000_000 } },
      { upsert: true },
    );
    await updatePolicy(tRec, "expense-agent", { maxAutonomyLevel: "execute", killSwitchEnabled: false, enabled: true }, adminActor);

    // killSwitchEnabled: false on expense-agent forces checkpoint even though AI-22 allows execute
    const res = await recordTransactionIntent(
      tRec,
      { kind: "user", id: "u-arjun", name: "Arjun", role: "finance" },
      {
        text: "Recorded rent bill from Sharma Properties ₹60,000 with 10% TDS 194I",
        amountMinor: 6_000_000,
        counterparty: "Sharma Properties",
        category: "rent",
        date: "2026-12-05",
        mode: "submit",
      },
    );
    expect(res.mode).toBe("checkpoint");
    expect(await JournalEntry.countDocuments({ tenantId: tRec })).toBe(0);

    // Inspect proposal payload lines: preview strips partnerId, internal lines carry Party._id and route TDS to tds_payable
    const prop = await AiActionProposal.findById(res.proposalId).lean();
    const params = (prop?.params ?? {}) as Record<string, any>;
    const lines: Array<Record<string, unknown>> =
      params.lineIds ?? params.fields?.lineIds ?? params.data?.lineIds ?? [];
    const apLine = lines.find((l) => String(l.label ?? "").includes("AP") || (Number(l.credit ?? 0) > 0 && String(l.partnerId ?? "") !== ""));
    expect(apLine).toBeTruthy();
    expect(String(apLine?.partnerId)).toBe(String(party._id));
    const previewArr = ((prop?.preview as any)?.posting ?? (res as any).preview?.lines ?? (res as any).preview?.posting ?? (res as any).lines ?? []) as Array<Record<string, unknown>>;
    expect(previewArr.length).toBeGreaterThan(0);
    expect(previewArr.every((l) => !("partnerId" in l))).toBe(true);
    const tdsLine = lines.find((l) => Number(l.credit ?? 0) > 0 && /^TDS\b/i.test(String(l.label ?? "")));
    expect(tdsLine).toBeTruthy();
    const tdsAcct = await Account.findById(tdsLine!.accountId).lean();
    expect(tdsAcct?.code).toBe("220910");
    expect(tdsAcct?.accountClass).toBe("tax_output");

    // Hard disable (enabled: false) refuses with AGENT_DISABLED 423
    await updatePolicy(tRec, "expense-agent", { enabled: false }, adminActor);
    await expect(
      recordTransactionIntent(
        tRec,
        { kind: "user", id: "u-arjun", name: "Arjun", role: "finance" },
        {
          text: "Recorded rent bill from Sharma Properties ₹60,000 with 10% TDS 194I",
          amountMinor: 6_000_000,
          counterparty: "Sharma Properties",
          category: "rent",
          date: "2026-12-05",
          mode: "submit",
        },
      ),
    ).rejects.toMatchObject({ code: "AGENT_DISABLED", status: 423 });
  });

  it("Chat 1 #3/#10: posting_agents and action-class kill switches stop Record Box auto-post; unclear expense or missing tax accounts ask instead of guessing", async () => {
    const { flipKillSwitch } = await import("@/lib/agents/proactive/killSwitches");
    const { recordTransactionIntent } = await import("@/lib/agents/recordBox");
    const arjun = { kind: "user" as const, id: ARJUN.id, name: "Arjun", role: "finance" };
    const kavya = { kind: "user" as const, id: KAVYA.id, name: "Kavya", role: "admin" };
    await updatePolicy(T, "expense-agent", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, kavya);

    // DET-13-style automatic trip pauses every posting agent (GT-PRA-04)
    await flipKillSwitch({ tenantId: T, scope: "tenant", targetKey: "posting_agents", active: true, automaticTrip: true, reason: "INV-2 broken", actor: { kind: "agent", id: "books-health" } });
    const killed = await recordTransactionIntent(T, arjun, { text: "Paid office rent ₹12,000 for November to Sharma Properties", mode: "submit", date: "2026-11-20" });
    expect(killed.mode).toBe("checkpoint");
    expect((killed.reasons ?? []).join(" ")).toMatch(/posting_agents/);
    await flipKillSwitch({ tenantId: T, scope: "tenant", targetKey: "posting_agents", active: false, reason: "Books fixed", actor: kavya });

    // "Auto-post off" for the action class: the agent still proposes (§70.8.5)
    await flipKillSwitch({ tenantId: T, scope: "action_class", targetKey: "expense.auto_post", active: true, reason: "Auto-post off", actor: kavya });
    const classKilled = await recordTransactionIntent(T, arjun, { text: "Paid office rent ₹11,000 for November to Sharma Properties", mode: "submit", date: "2026-11-21" });
    expect(classKilled.mode).toBe("checkpoint");
    expect((classKilled.reasons ?? []).join(" ")).toMatch(/expense\.auto_post/);
    await flipKillSwitch({ tenantId: T, scope: "action_class", targetKey: "expense.auto_post", active: false, reason: "Back on", actor: kavya });

    // No category: ask which expense account instead of taking the first one (DEC-DA-03)
    await expect(
      recordTransactionIntent(T, arjun, { text: "Paid ₹4,000 for courier charges to Bluedart", mode: "preview", date: "2026-11-22" }),
    ).rejects.toMatchObject({ code: "EXPENSE_ACCOUNT_REQUIRED", status: 422, details: { slot: "expenseAccountId" } });
    const rent = await Account.findOne({ tenantId: T, code: "619810" }).lean<{ _id: unknown }>();
    const answered = await recordTransactionIntent(T, arjun, {
      text: "Paid ₹4,000 for courier charges to Bluedart", mode: "preview", date: "2026-11-22", expenseAccountId: String(rent!._id),
    });
    expect(answered.lines[0].accountCode).toBe("619810");

    // GST with no input-GST account refuses instead of booking tax to the bank
    const tTax = `t-rb-tax-${oid().toString()}`;
    await Account.create([
      { tenantId: tTax, code: "619911", name: "Office Rent", accountClass: "other_expense" },
      { tenantId: tTax, code: "111911", name: "HDFC Bank", accountClass: "bank" },
    ]);
    await expect(
      recordTransactionIntent(tTax, arjun, { text: "Paid office rent ₹10,000 plus 18% GST to Sharma Properties", mode: "preview", date: "2026-11-22" }),
    ).rejects.toMatchObject({ code: "TAX_ACCOUNT_REQUIRED", status: 422 });
  });
});
