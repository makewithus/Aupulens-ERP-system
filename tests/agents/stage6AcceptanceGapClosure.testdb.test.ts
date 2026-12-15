/**
 * Stage 6 Acceptance Criteria Closure Suite (`AC-UPG-001`, `002`, `003`, `005`, `006`):
 * Verifies the named upgrade acceptance criteria that previously had partial or indirect test coverage.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import Counter from "@/models/shared/Counter";
import DocumentAudit from "@/models/shared/DocumentAudit";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { drillCell } from "@/lib/accounting/statements/drill";
import { resolvePostSignInTarget } from "@/lib/navigation/legacyRedirects";
import { formatAccountForDisplay, isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";
import { ProposalCard } from "@/components/agents/ProposalCard";
import { ExplainButton } from "@/components/agents/ExplainButton";
import { GET as digestGet } from "@/app/api/v2/agents/digest/route";
import { PUT as policyPut } from "@/app/api/v2/ai/policies/[id]/route";
import { POST as askPost } from "@/app/api/v2/agents/ask/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-upg-ac";
const oid = () => new mongoose.Types.ObjectId();

const ADMIN_U = { id: oid().toString(), tenantId: T, role: "admin", name: "Vikram Owner", email: "owner@upg.test" };
const FINANCE_U = { id: oid().toString(), tenantId: T, role: "finance", name: "Arjun Accountant", email: "arjun@upg.test" };

function req(url: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

describe("AC-UPG-001, AC-UPG-002 & AC-UPG-006 (unit + UI rendering)", () => {
  it("AC-UPG-001: Routes Accountant sign-in to /finance/today Work Queue when upgrade nativeNav flag is on", () => {
    expect(resolvePostSignInTarget("/finance/summary", "finance", true)).toBe("/finance/today");
    expect(resolvePostSignInTarget("/finance/summary", "finance", false)).toBe("/finance/summary");
    expect(resolvePostSignInTarget("/admin/dashboard", "admin", true)).toBe("/admin/dashboard");
  });

  it("AC-UPG-002: ProposalCard renders consequence preview, evidence, confidence band, failed gate, and one primary Approve action", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProposalCard, {
        proposal: {
          _id: "prop-1",
          agentId: "ap-clerk",
          actionType: "create_doc",
          status: "proposed",
          confidence: 0.92,
          params: {},
          preview: {
            summary: "Book AWS hosting invoice",
            reason: "Auto-coded via vendor pattern",
            notAutomaticReason: "First-time vendor requires human check",
            evidence: [{ label: "Invoice #AWS-101 matched", ref: "/finance/bills/aws-101" }],
            posting: [
              { account: "611010", accountName: "611010 · Cloud Infrastructure", debitMinor: 500_000, creditMinor: 0 },
              { account: "210110", accountName: "210110 · Trade Payables", debitMinor: 0, creditMinor: 500_000 },
            ],
          },
        },
      }),
    );

    expect(html).toContain('data-testid="proposal-consequence"');
    expect(html).toContain('data-testid="proposal-evidence"');
    expect(html).toContain('data-testid="proposal-confidence"');
    expect(html).toContain("HIGH confidence");
    expect(html).toContain('data-testid="proposal-failed-gate"');
    expect(html).toContain("First-time vendor requires human check");
    expect(html).toContain(">Approve</button>");
  });

  it("AC-UPG-006: Business owner at L0 sees plain names on Work Items and never sees GL account codes", () => {
    expect(isBusinessOwnerL0Role("admin")).toBe(true);
    expect(isBusinessOwnerL0Role("finance")).toBe(false);
    expect(formatAccountForDisplay({ account: "610310", accountName: "610310 · Office Rent" }, { hideAccountCodes: true })).toBe("Office Rent");
    expect(formatAccountForDisplay({ account: "610310" }, { hideAccountCodes: true })).toBe("Ledger account");

    const ownerHtml = renderToStaticMarkup(
      React.createElement(ProposalCard, {
        hideAccountCodes: true,
        proposal: {
          _id: "prop-owner",
          agentId: "expense-agent",
          actionType: "create_doc",
          status: "proposed",
          confidence: 0.91,
          params: {},
          preview: {
            summary: "December office rent",
            posting: [
              { account: "610310", accountName: "610310 · Office Rent", debitMinor: 250_000, creditMinor: 0 },
              { account: "210110", accountName: "210110 · Trade Payables", debitMinor: 0, creditMinor: 250_000 },
            ],
          },
        },
      }),
    );

    expect(ownerHtml).toContain("Office Rent");
    expect(ownerHtml).toContain("Trade Payables");
    expect(ownerHtml).not.toContain("610310");
    expect(ownerHtml).not.toContain("210110");
  });
});

describe.skipIf(!runDb)("AC-UPG-001, AC-UPG-003 & AC-UPG-005 (DB integration, 27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      AiActionProposal.init(),
      AiAttentionItem.init(),
      AiWorkflowPolicy.init(),
      Counter.init(),
      DocumentAudit.init(),
      JournalEntry.init(),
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
      AiActionProposal.deleteMany(q),
      AiAttentionItem.deleteMany(q),
      AiWorkflowPolicy.deleteMany(q),
      Counter.deleteMany(q),
      mongoose.connection.collection("doc_audits").deleteMany(q),
      mongoose.connection.collection("audit_chain_heads").deleteMany({ _id: T as any }),
      JournalEntry.deleteMany(q),
    ]);

    await Organization.create({
      name: "UPG Acceptance Org",
      subdomain: T,
      ownerUserId: ADMIN_U.id,
      isActive: true,
      settings: { ledger: { v2: { reports: true, write: true } }, ai: { nativeNav: true } },
    });
    await User.create([
      { _id: ADMIN_U.id, tenantId: T, name: ADMIN_U.name, email: ADMIN_U.email, role: "admin", password: "Password1!", phone: "9000000101", isActive: true },
      { _id: FINANCE_U.id, tenantId: T, name: FINANCE_U.name, email: FINANCE_U.email, role: "finance", password: "Password1!", phone: "9000000102", isActive: true },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: ADMIN_U.id, rows: inStartingChart(["ind-as"]) });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
  });

  it("AC-UPG-001: Work Queue digest sorts open items deterministically by money-at-risk DESC then earliest due date", async () => {
    await AiAttentionItem.create([
      {
        tenantId: T,
        workflowId: "ap-clerk",
        module: "finance",
        kind: "proposal",
        priority: "low",
        severity: "info",
        status: "open",
        state: "open",
        what: "Small late due",
        why: "Lower amount",
        amountMinor: 50_000,
        due: new Date("2026-12-20T00:00:00Z"),
        dedupeKey: "wq-1",
      },
      {
        tenantId: T,
        workflowId: "ap-clerk",
        module: "finance",
        kind: "proposal",
        priority: "critical",
        severity: "critical",
        status: "open",
        state: "open",
        what: "Largest item earliest",
        why: "Highest exposure",
        amountMinor: 5_000_000,
        due: new Date("2026-12-18T00:00:00Z"),
        dedupeKey: "wq-2",
      },
      {
        tenantId: T,
        workflowId: "bank-matcher",
        module: "finance",
        kind: "exception",
        priority: "high",
        severity: "warn",
        status: "open",
        state: "open",
        what: "Same amount later due",
        why: "Tie-breaker check",
        amountMinor: 5_000_000,
        due: new Date("2026-12-25T00:00:00Z"),
        dedupeKey: "wq-3",
      },
    ]);

    (auth as any).mockResolvedValue({ user: FINANCE_U });
    const res = await digestGet(req("/api/v2/agents/digest"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.digest.needsYou.map((x: any) => x.what)).toEqual([
      "Largest item earliest",
      "Same amount later due",
      "Small late due",
    ]);
  });

  it("AC-UPG-003: Refuses L3->L4 graduation without §60.3 evidence naming the missing gate, then allows after clean sample exists", async () => {
    (auth as any).mockResolvedValue({ user: ADMIN_U });

    const failRes = await policyPut(
      req("/api/v2/ai/policies/expense-agent", "PUT", { maxAutonomyLevel: "controlled_autonomous" }),
      { params: Promise.resolve({ id: "expense-agent" }) },
    );
    expect(failRes.status).toBe(422);
    const failJson = await failRes.json();
    expect(failJson.code).toBe("GRADUATION_EVIDENCE_REQUIRED");
    expect(failJson.error).toContain("sample_decisions");

    // Seed 50 clean executed proposals with 0 edits/rejections
    const docs = Array.from({ length: 50 }, (_, idx) => ({
      tenantId: T,
      userId: new mongoose.Types.ObjectId(FINANCE_U.id),
      agentId: "expense-agent",
      module: "finance",
      actionType: "create_doc",
      status: "executed",
      editCount: 0,
      params: { docType: "finance.journal" },
      preview: { summary: `Clean proposal ${idx}` },
      applyKey: `grad-${idx}`,
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
    }));
    await AiActionProposal.insertMany(docs);

    const okRes = await policyPut(
      req("/api/v2/ai/policies/expense-agent", "PUT", { maxAutonomyLevel: "controlled_autonomous" }),
      { params: Promise.resolve({ id: "expense-agent" }) },
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.policy.maxAutonomyLevel).toBe("controlled_autonomous");
  });

  it("AC-UPG-005: Explain trace links statement figure to L1 accounts & L2 journal lines summing back to the exact total", async () => {
    const explainMarkup = renderToStaticMarkup(
      React.createElement(ExplainButton, { query: "What are our total assets on the balance sheet?" }),
    );
    expect(explainMarkup).toContain("Explain: What are our total assets on the balance sheet?");

    const bankAcc = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const cashAcc = await Account.findOne({ tenantId: T, accountClass: "cash" }).lean<any>();
    const revAcc = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    await createPostedJournalEntry({
      tenantId: T,
      voucherType: "journal",
      createdBy: FINANCE_U.id,
      header: { name: "JV-AC005-1", date: new Date(), journalType: "general", ref: "Asset trace" },
      lineIds: [
        { accountId: bankAcc._id, debit: 300_000, credit: 0, label: "Bank" },
        { accountId: cashAcc._id, debit: 150_000, credit: 0, label: "Cash" },
        { accountId: revAcc._id, debit: 0, credit: 450_000, label: "Sales" },
      ],
    });

    (auth as any).mockResolvedValue({ user: ADMIN_U });
    const askRes = await askPost(
      req("/api/v2/agents/ask", "POST", { question: "What are our total assets on the balance sheet?" }),
    );
    expect(askRes.status).toBe(200);
    const askJson = await askRes.json();
    const assetCite = askJson.citations[0];
    expect(assetCite.amount).toBe(450_000);

    const l1 = await drillCell(T, assetCite.cellKey, "bs", { level: "accounts" });
    expect(l1.level).toBe("accounts");
    if (l1.level === "accounts") {
      const l1SumMinor = l1.groups.reduce<number>((sum, a) => sum + a.amountMinor, 0);
      expect(l1SumMinor).toBe(assetCite.amountMinor);

      let l2TotalMinor = 0;
      for (const acct of l1.groups) {
        const l2 = await drillCell(T, assetCite.cellKey, "bs", { level: "lines", accountId: acct.accountId });
        if (l2.level === "lines" && typeof l2.totalMinor === "number") l2TotalMinor += l2.totalMinor;
      }
      expect(l2TotalMinor).toBe(assetCite.amountMinor);
    }
  });
});

