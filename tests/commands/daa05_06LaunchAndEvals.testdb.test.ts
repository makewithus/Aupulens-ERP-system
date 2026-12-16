import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import PeriodClosing from "@/models/finance/PeriodClosing";
import PostingRule from "@/models/finance/PostingRule";
import User from "@/models/auth/User";
import CommandRun from "@/models/ai/CommandRun";
import ResolverAlias from "@/models/ai/ResolverAlias";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureLedgerStoreReady } from "@/lib/accounting/ledgerStore";
import { PERIOD_CLOSING_STATUS } from "@/lib/constants/statuses";
import { runCommandEvalSuite } from "@/lib/commands/evals";
import { GET as cmdListGet, POST as cmdCreatePost } from "@/app/api/v2/commands/route";
import { POST as cmdAnswerPost } from "@/app/api/v2/commands/[id]/answer/route";
import { POST as cmdApprovePost } from "@/app/api/v2/commands/[id]/approve/route";
import { POST as cmdUndoPost } from "@/app/api/v2/commands/[id]/undo/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-daa-launch";
const oid = () => new mongoose.Types.ObjectId().toString();

const FIN_CREATOR = { id: oid(), tenantId: T, role: "finance", name: "Arjun", email: "arjun@daa.test" };
const FIN_APPROVER = { id: oid(), tenantId: T, role: "finance", name: "Meera", email: "meera@daa.test" };
const ADMIN_CREATOR = { id: oid(), tenantId: T, role: "admin", name: "Kavya", email: "kavya@daa.test" };
const ADMIN_APPROVER = { id: oid(), tenantId: T, role: "admin", name: "Rohan", email: "rohan@daa.test" };

function makeReq(urlPath: string, method = "GET", body?: unknown) {
  return new NextRequest(new URL(urlPath, "http://localhost:3000"), {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

describe("§70 DAA-14 E1..E4 Eval Suite", () => {
  it("passes all E1..E4 thresholds deterministically without vendor LLM calls", () => {
    const report = runCommandEvalSuite();
    expect(report.ok).toBe(true);
    for (const s of report.suites) {
      expect(s.ok).toBe(true);
    }
  });
});

describe.skipIf(!runDb)("§70 DAA-05..06 Launch Commands End-to-End DB Suite (27183)", () => {
  let sharmaPropsId = "";
  let alphaVendorId = "";
  let customerAcmeId = "";
  let rentAccId = "";
  let hdfcId = "";
  let iciciId = "";
  let apAccId = "";

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Account.init(),
      AccountRole.init(),
      Counter.init(),
      Invoice.init(),
      JournalEntry.init(),
      Organization.init(),
      Party.init(),
      PartyRole.init(),
      PeriodClosing.init(),
      PostingRule.init(),
      User.init(),
      CommandRun.init(),
      ResolverAlias.init(),
    ]);
  }, 60_000);

  beforeEach(async () => {
    const q = { tenantId: T };
    await Promise.all([
      Organization.collection.deleteMany({ subdomain: T }),
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      Counter.deleteMany(q),
      Invoice.deleteMany(q),
      JournalEntry.deleteMany(q),
      Party.deleteMany(q),
      PartyRole.deleteMany(q),
      PeriodClosing.deleteMany(q),
      User.deleteMany(q),
      CommandRun.deleteMany(q),
      ResolverAlias.deleteMany(q),
    ]);
    await mongoose.connection.collection("doc_audits").deleteMany(q);

    await Organization.collection.insertOne({
      name: "Kaveri Launch",
      subdomain: T,
      ownerUserId: new mongoose.Types.ObjectId(ADMIN_CREATOR.id),
      isActive: true,
      settings: { country: "India", ledger: { v2: { enabled: true, reports: true } } },
    });
    await User.create([
      { _id: FIN_CREATOR.id, tenantId: T, name: FIN_CREATOR.name, email: FIN_CREATOR.email, phone: "9876543210", role: "finance", password: "TestPassword@123" },
      { _id: FIN_APPROVER.id, tenantId: T, name: FIN_APPROVER.name, email: FIN_APPROVER.email, phone: "9876543211", role: "finance", password: "TestPassword@123" },
      { _id: ADMIN_CREATOR.id, tenantId: T, name: ADMIN_CREATOR.name, email: ADMIN_CREATOR.email, phone: "9876543212", role: "admin", password: "TestPassword@123" },
    ]);

    await ensureLedgerStoreReady();
    await applyStartingChart({ tenantId: T, createdBy: ADMIN_CREATOR.id, rows: inStartingChart(["ind-as"]) });

    const [rentAcc, officeAcc, softAcc, hdfc, icici, accruedAcc] = await Account.create([
      { tenantId: T, code: "619810", name: "Rent Expense", accountName: "Rent Expense", accountClass: "other_expense" },
      { tenantId: T, code: "619820", name: "Office Supplies", accountName: "Office Supplies", accountClass: "other_expense" },
      { tenantId: T, code: "619830", name: "Software Subscriptions", accountName: "Software Subscriptions", accountClass: "other_expense" },
      { tenantId: T, code: "110290", name: "HDFC Bank", accountName: "HDFC Bank", accountClass: "bank", controlRole: "BANK" },
      { tenantId: T, code: "110291", name: "ICICI Bank", accountName: "ICICI Bank", accountClass: "bank", controlRole: "BANK" },
      { tenantId: T, code: "212390", name: "Accrued Audit & Expense", accountName: "Accrued Audit & Expense", accountClass: "accrued_expense" },
    ]);
    // Give HDFC & ICICI comfortable opening balance via bank posting or ignore H-09 in observe mode
    expect(accruedAcc._id).toBeTruthy();
    expect(officeAcc._id).toBeTruthy();
    expect(softAcc._id).toBeTruthy();
    rentAccId = String(rentAcc._id);
    hdfcId = String(hdfc._id);
    iciciId = String(icici._id);

    const ap = await Account.findOne({ tenantId: T, controlRole: "AP" }).lean<{ _id: unknown }>();
    apAccId = String(ap!._id);

    const [p1, p2, p3, c1] = await Party.create([
      { tenantId: T, kind: "company", legalName: "Sharma Properties Pvt Ltd", displayName: "Sharma Properties", nameNorm: "sharma properties", gstins: [], tags: [] },
      { tenantId: T, kind: "company", legalName: "Sharma Enterprises LLP", displayName: "Sharma Enterprises", nameNorm: "sharma enterprises", gstins: [], tags: [] },
      { tenantId: T, kind: "company", legalName: "Alpha Metals Pvt Ltd", displayName: "Alpha Metals", nameNorm: "alpha metals", gstins: [], tags: [] },
      { tenantId: T, kind: "company", legalName: "Acme Traders Pvt Ltd", displayName: "Acme Traders", nameNorm: "acme traders", gstins: [], tags: [] },
    ]);
    await PartyRole.create([
      { tenantId: T, partyId: p1._id, role: "vendor", status: "active" },
      { tenantId: T, partyId: p2._id, role: "vendor", status: "active" },
      { tenantId: T, partyId: p3._id, role: "vendor", status: "active" },
      { tenantId: T, partyId: c1._id, role: "customer", status: "active" },
    ]);
    sharmaPropsId = String(p1._id);
    alphaVendorId = String(p3._id);
    customerAcmeId = String(c1._id);
  });

  it("GT-DA-01 & GT-DA-02: resolves ambiguous Sharma via pick->alias, builds TDS 194I (₹6,000 TDS / ₹54,000 net), and posts exact lines on approve", async () => {
    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);

    const cRes = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Paid ₹60,000 rent to Sharma from HDFC on 2026-10-15" }));
    expect(cRes.status).toBe(200);
    const created = await cRes.json();
    expect(created.outcome).toBe("asking");
    const runId = created.run._id;
    const partyQ = created.run.questions.find((q: any) => q.slot === "party");
    expect(partyQ.kind).toBe("pick");
    expect(partyQ.options).toHaveLength(2);

    const aRes = await cmdAnswerPost(
      makeReq(`/api/v2/commands/${runId}/answer`, "POST", {
        answers: { party: { targetId: sharmaPropsId, rememberAlias: true } },
      }),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(aRes.status).toBe(200);
    const answered = await aRes.json();
    expect(answered.outcome).toBe("proposed");
    expect(answered.run.preview.hash).toBeTruthy();
    expect(answered.run.readback).toContain("60,000.00");
    expect(answered.run.readback).toContain("TDS Sec 194I");
    expect(answered.run.draft.tdsMinor).toBe(600_000);
    expect(answered.run.draft.netPaidMinor).toBe(5_400_000);

    // Distinct approver approves cleanly
    vi.mocked(auth).mockResolvedValue({ user: FIN_APPROVER } as any);
    const pRes = await cmdApprovePost(
      makeReq(`/api/v2/commands/${runId}/approve`, "POST", { comment: "Verified rent invoice" }),
      { params: Promise.resolve({ id: runId }) },
    );
    const exec = await pRes.json();
    expect(pRes.status, JSON.stringify(exec)).toBe(200);
    expect(exec.entryIds).toHaveLength(1);

    const posted = await JournalEntry.findById(exec.entryIds[0]).lean<Record<string, any>>();
    expect(posted?.status).toBe("posted");
    const drSum = posted!.lineIds.reduce((s: number, l: any) => s + Number(l.debit ?? 0), 0);
    const crSum = posted!.lineIds.reduce((s: number, l: any) => s + Number(l.credit ?? 0), 0);
    expect(drSum).toBe(60000);
    expect(crSum).toBe(60000);
    expect(posted!.lineIds.some((l: any) => String(l.accountId) === hdfcId && Number(l.credit) === 54000)).toBe(true);
    const chosenExpenseAccId = String(answered.run.draft.expenseAccountId);
    expect(chosenExpenseAccId || rentAccId).toBeTruthy();
    expect(posted!.lineIds.some((l: any) => String(l.accountId) === chosenExpenseAccId && Number(l.debit) === 60000)).toBe(true);

    // Audit written cleanly
    const audit = await mongoose.connection.collection("doc_audits").findOne({ tenantId: T, action: "command.fin.payment.make" });
    expect(audit).toBeTruthy();
  });

  it("GT-DA-03 & AC-DA-03 / GT-DA-12: settles open vendor bill cleanly, and refuses PREVIEW_STALE when bill is paid before approve", async () => {
    const bill = await Invoice.create({
      tenantId: T,
      name: "BILL-ALPHA-1",
      partnerId: alphaVendorId,
      vendorId: alphaVendorId,
      invoiceDate: new Date("2026-10-01T00:00:00Z"),
      dueDate: new Date("2026-10-20T00:00:00Z"),
      state: "posted",
      moveType: "in_invoice",
      currencyId: "INR",
      payableAccountId: apAccId,
      invoiceLines: [{ productId: new mongoose.Types.ObjectId(), name: "Steel rods", quantity: 1, priceUnit: 30000, priceSubtotal: 30000, taxIds: [] }],
      amountUntaxed: 30000,
      amountTax: 0,
      amountTotal: 30000,
      amountResidual: 30000,
      paymentState: "not_paid",
    });

    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);
    const res1 = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Pay ₹30,000 to Alpha Metals from HDFC on 2026-10-15" }));
    const created1 = await res1.json();
    expect(created1.outcome).toBe("proposed");
    expect(created1.run.draft.mode).toBe("bill_settlement");

    // Mutate open bill before approval -> stale hash must abort with 409 PREVIEW_STALE
    await Invoice.updateOne({ _id: bill._id }, { $set: { amountResidual: 0, paymentState: "paid" } });
    vi.mocked(auth).mockResolvedValue({ user: FIN_APPROVER } as any);
    const staleRes = await cmdApprovePost(
      makeReq(`/api/v2/commands/${created1.run._id}/approve`, "POST", {}),
      { params: Promise.resolve({ id: created1.run._id }) },
    );
    expect(staleRes.status).toBe(409);
    const staleBody = await staleRes.json();
    expect(staleBody.code).toBe("PREVIEW_STALE");

    // Now reopen residual and run clean approval (distinct creator vs approver)
    await Invoice.updateOne({ _id: bill._id }, { $set: { amountResidual: 30000, paymentState: "not_paid" } });
    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);
    const res2 = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Pay ₹30,000 to Alpha Metals from HDFC on 2026-10-15" }));
    const created2 = await res2.json();
    vi.mocked(auth).mockResolvedValue({ user: FIN_APPROVER } as any);
    const okRes = await cmdApprovePost(
      makeReq(`/api/v2/commands/${created2.run._id}/approve`, "POST", {}),
      { params: Promise.resolve({ id: created2.run._id }) },
    );
    const okBody = await okRes.json();
    expect(okRes.status, JSON.stringify(okBody)).toBe(200);
    const updatedBill = await Invoice.findById(bill._id).lean<{ amountResidual: number; paymentState: string }>();
    expect(updatedBill?.amountResidual).toBe(0);
    expect(updatedBill?.paymentState).toBe("paid");
  });

  it("GT-DA-05 & GT-DA-06: closed period refuses PERIOD_LOCKED (409), and self-approved reclass refuses SOD_VIOLATION (403)", async () => {
    await PeriodClosing.create({
      tenantId: T,
      name: "Oct 2026",
      month: 10,
      fiscalYear: 2026,
      startDate: new Date("2026-10-01T00:00:00Z"),
      endDate: new Date("2026-10-31T23:59:59Z"),
      status: PERIOD_CLOSING_STATUS.CLOSED,
      createdBy: ADMIN_CREATOR.id,
    });

    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);
    const lockCreate = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Transfer ₹10,000 from HDFC to ICICI on 2026-10-15" }));
    const lockRun = await lockCreate.json();
    expect(lockRun.run.preview.summary.blockingCode).toBe("PERIOD_LOCKED");

    vi.mocked(auth).mockResolvedValue({ user: FIN_APPROVER } as any);
    const lockApprove = await cmdApprovePost(
      makeReq(`/api/v2/commands/${lockRun.run._id}/approve`, "POST", {}),
      { params: Promise.resolve({ id: lockRun.run._id }) },
    );
    expect(lockApprove.status).toBe(409);
    expect((await lockApprove.json()).code).toBe("PERIOD_LOCKED");

    // Reopen period -> test GT-DA-06 SoD on fin.journal.reclass
    await PeriodClosing.deleteMany({ tenantId: T });
    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);
    const rcCreate = await cmdCreatePost(
      makeReq("/api/v2/commands", "POST", { text: "Reclassify ₹15,000 from Office Supplies to Software Subscriptions on 2026-10-15" }),
    );
    const rcRun = await rcCreate.json();
    expect(rcRun.outcome).toBe("proposed");

    // Same user trying to approve -> 403 SOD_VIOLATION
    const selfApprove = await cmdApprovePost(
      makeReq(`/api/v2/commands/${rcRun.run._id}/approve`, "POST", {}),
      { params: Promise.resolve({ id: rcRun.run._id }) },
    );
    expect(selfApprove.status).toBe(403);
    expect((await selfApprove.json()).code).toBe("SOD_VIOLATION");

    // Different user succeeds
    vi.mocked(auth).mockResolvedValue({ user: FIN_APPROVER } as any);
    const otherApprove = await cmdApprovePost(
      makeReq(`/api/v2/commands/${rcRun.run._id}/approve`, "POST", {}),
      { params: Promise.resolve({ id: rcRun.run._id }) },
    );
    expect(otherApprove.status).toBe(200);
  });

  it("GT-DA-09, GT-DA-07 & GT-DA-08: Accrual U1 mirror undo, Customer receipt, Ask statement, and Admin permission grant + U4 undo", async () => {
    vi.mocked(auth).mockResolvedValue({ user: FIN_CREATOR } as any);

    // 1. Accrual + Approve + Mirror Undo (GT-DA-09)
    const acCreate = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Accrue ₹45,000 for Rent Expense on 2026-10-15" }));
    const acRun = await acCreate.json();
    expect(acRun.outcome).toBe("proposed");
    const acApprove = await cmdApprovePost(makeReq(`/api/v2/commands/${acRun.run._id}/approve`, "POST", {}), {
      params: Promise.resolve({ id: acRun.run._id }),
    });
    expect(acApprove.status).toBe(200);
    const acExec = await acApprove.json();
    const origEntryId = acExec.entryIds[0];

    const undoRes = await cmdUndoPost(
      makeReq(`/api/v2/commands/${acRun.run._id}/undo`, "POST", { reason: "Double accrual entered" }),
      { params: Promise.resolve({ id: acRun.run._id }) },
    );
    expect(undoRes.status).toBe(200);
    const undone = await undoRes.json();
    expect(undone.reversalEntryIds).toHaveLength(1);
    const origDoc = await JournalEntry.findById(origEntryId).lean<{ isReversed?: boolean }>();
    const revDoc = await JournalEntry.findById(undone.reversalEntryIds[0]).lean<{ lineIds: any[] }>();
    expect(origDoc?.isReversed).toBe(true);
    expect(revDoc?.lineIds[0].credit || revDoc?.lineIds[1].credit).toBe(45000);

    // 2. Customer receipt
    const rcptRes = await cmdCreatePost(
      makeReq("/api/v2/commands", "POST", { text: `Received ₹50,000 from Acme Traders into HDFC on 2026-10-15` }),
    );
    const rcptRun = await rcptRes.json();
    expect(rcptRun.outcome).toBe("proposed");
    expect(rcptRun.run.draft.partyId).toBe(customerAcmeId);
    expect(rcptRun.run.draft.bankAccountId).toBe(hdfcId);

    // 3. Read-only Ask (U8 undo blocked 422)
    const askRes = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "What is our cash balance today?" }));
    const askBody = await askRes.json();
    expect(askBody.outcome).toBe("executed");
    expect(askBody.readOnlyAnswer.answer).toContain("Finance Today");
    const askUndo = await cmdUndoPost(makeReq(`/api/v2/commands/${askBody.run._id}/undo`, "POST", { reason: "test" }), {
      params: Promise.resolve({ id: askBody.run._id }),
    });
    expect(askUndo.status).toBe(422);

    // 4. Admin grant + U4 Undo (ADMIN_CREATOR creates, ADMIN_APPROVER approves)
    vi.mocked(auth).mockResolvedValue({ user: ADMIN_CREATOR } as any);
    const grantCreate = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text: "Grant finance.close.override permission to Arjun" }));
    const grantRun = await grantCreate.json();
    expect(grantRun.outcome).toBe("proposed");

    vi.mocked(auth).mockResolvedValue({ user: ADMIN_APPROVER } as any);
    const grantApprove = await cmdApprovePost(makeReq(`/api/v2/commands/${grantRun.run._id}/approve`, "POST", {}), {
      params: Promise.resolve({ id: grantRun.run._id }),
    });
    expect(grantApprove.status).toBe(200);
    const arjunAfter = await User.findById(FIN_CREATOR.id).lean<{ permissions?: string[] }>();
    expect(arjunAfter?.permissions).toContain("finance.close.override");

    const grantUndo = await cmdUndoPost(makeReq(`/api/v2/commands/${grantRun.run._id}/undo`, "POST", { reason: "Temporary override done" }), {
      params: Promise.resolve({ id: grantRun.run._id }),
    });
    expect(grantUndo.status).toBe(200);
    const arjunRestored = await User.findById(FIN_CREATOR.id).lean<{ permissions?: string[] }>();
    expect(arjunRestored?.permissions ?? []).not.toContain("finance.close.override");

    // 5. History + catalog listing
    const listRes = await cmdListGet(makeReq("/api/v2/commands?limit=10", "GET"));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.runs.length).toBeGreaterThanOrEqual(4);
    expect(iciciId).toBeTruthy();
  });
});
