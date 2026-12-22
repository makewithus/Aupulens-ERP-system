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
import { POST as cmdRejectPost } from "@/app/api/v2/commands/[id]/reject/route";
import { GET as cmdOneGet } from "@/app/api/v2/commands/[id]/route";
import { POST as agentsAskPost } from "@/app/api/v2/agents/ask/route";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-daa-launch";
const oid = () => new mongoose.Types.ObjectId().toString();

const FIN_CREATOR = { id: oid(), tenantId: T, role: "finance", name: "Arjun", email: "arjun@daa.test" };
const FIN_APPROVER = { id: oid(), tenantId: T, role: "finance", name: "Meera", email: "meera@daa.test" };
const SALES_USER = { id: oid(), tenantId: T, role: "sales", name: "Sana", email: "sana@daa.test" };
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

  // ── F30–F35 regressions ──────────────────────────────────────────
  type Res = { status: number; body: any };
  const say = async (user: any, text: string): Promise<Res> => {
    vi.mocked(auth).mockResolvedValue({ user } as any);
    const res = await cmdCreatePost(makeReq("/api/v2/commands", "POST", { text }));
    return { status: res.status, body: await res.json() };
  };
  const act = async (handler: any, user: any, id: string, body: unknown = {}): Promise<Res> => {
    vi.mocked(auth).mockResolvedValue({ user } as any);
    const res = await handler(makeReq(`/api/v2/commands/${id}`, "POST", body), { params: Promise.resolve({ id }) });
    return { status: res.status, body: await res.json() };
  };
  const openDoc = (name: string, partyId: string, total: number, residual: number, over: Record<string, unknown> = {}) =>
    Invoice.create({
      tenantId: T, name, partnerId: partyId, vendorId: partyId, invoiceDate: new Date("2026-10-01T00:00:00Z"), dueDate: new Date("2026-10-20T00:00:00Z"),
      state: "posted", moveType: "in_invoice", currencyId: "INR", payableAccountId: apAccId,
      invoiceLines: [{ productId: new mongoose.Types.ObjectId(), name: "x", quantity: 1, priceUnit: total, priceSubtotal: total, taxIds: [] }],
      amountUntaxed: total, amountTax: 0, amountTotal: total, amountResidual: residual, paymentState: residual < total ? "partial" : "not_paid", ...over,
    } as any);
  const journalCount = () => JournalEntry.countDocuments({ tenantId: T });
  const jeLines = async (id: string) =>
    (await JournalEntry.findById(id).lean<any>()).lineIds.map((l: any) => [String(l.accountId), Number(l.debit ?? 0), Number(l.credit ?? 0)]);

  it("F30: rent named with the rent bill open asks, then settles the bill (Dr creditors 54,000, Cr HDFC 54,000)", async () => {
    const bill = await openDoc("RB-12", sharmaPropsId, 60000, 54000);
    const asked = await say(FIN_CREATOR, "Paid ₹60,000 rent to Sharma Properties from HDFC on 2026-10-15");
    expect(asked.body.outcome).toBe("asking");
    const q = asked.body.run.questions[0];
    expect(q.slot).toBe("settlement");
    expect(q.options.map((o: any) => o.id)).toEqual([`settle:${bill._id}`, "settle:oldest", "settle:none"]);

    const id = asked.body.run._id;
    expect((await act(cmdAnswerPost, FIN_CREATOR, id, { answers: { settlement: { targetId: `settle:${oid()}` } } })).status).toBe(422);
    const picked = await act(cmdAnswerPost, FIN_CREATOR, id, { answers: { settlement: { targetId: `settle:${bill._id}` } } });
    expect(picked.body.outcome).toBe("proposed");
    expect(picked.body.run.draft).toMatchObject({ mode: "bill_settlement", grossMinor: 5_400_000, tdsMinor: 0, netPaidMinor: 5_400_000 });

    const done = await act(cmdApprovePost, FIN_APPROVER, id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await jeLines(done.body.entryIds[0])).toEqual([[apAccId, 54000, 0], [hdfcId, 0, 54000]]);
    expect(await Invoice.findById(bill._id).lean()).toMatchObject({ amountResidual: 0, paymentState: "paid" });
  });

  it("F30: an exact amount settles without a question even when a purpose is named; a new amount asks again", async () => {
    await openDoc("RB-13", sharmaPropsId, 54000, 54000);
    const exact = await say(FIN_CREATOR, "Paid ₹54,000 rent to Sharma Properties from HDFC on 2026-10-15");
    expect(exact.body.run.draft.mode).toBe("bill_settlement");
    const changed = await act(cmdAnswerPost, FIN_CREATOR, exact.body.run._id, { answers: { amount: { text: "₹20,000" } } });
    expect(changed.body.outcome).toBe("asking");
    const part = await act(cmdAnswerPost, FIN_CREATOR, exact.body.run._id, { answers: { settlement: { targetId: "settle:oldest" } } });
    expect(part.body.run.draft.allocations[0].settleMinor).toBe(2_000_000);
  });

  it("F31: no second TDS when the bill already withheld it (by balance or by its journal); an unwithheld bill still deducts", async () => {
    await PartyRole.updateMany({ tenantId: T, partyId: { $in: [sharmaPropsId, alphaVendorId] } }, { $set: { "tax.tdsSection": "194I" } });
    const net = await openDoc("RB-14", sharmaPropsId, 60000, 54000);
    const byBalance = await say(FIN_CREATOR, "Pay ₹54,000 to Sharma Properties from HDFC on 2026-10-15");
    expect(byBalance.body.run.draft).toMatchObject({ tdsMinor: 0, netPaidMinor: 5_400_000 });
    expect(byBalance.body.run.readback).toContain("already withheld on RB-14");

    // TDS withheld on the bill's own journal, then part paid, so the balance alone does not show it.
    const tds = await Account.findOne({ tenantId: T, accountClass: "tax_output", name: /TDS/i }).lean<any>();
    const role = await AccountRole.findOne({ tenantId: T, role: "tds_payable" }).lean<any>();
    const tdsId = role?.accountId ?? tds?._id;
    expect(tdsId).toBeTruthy();
    await Invoice.updateOne({ _id: net._id }, { $set: { amountResidual: 51000 } });
    await JournalEntry.collection.insertOne({
      tenantId: T, status: "posted", header: { name: "JE/RB-14", ref: "RB-14", date: new Date("2026-10-01"), journalType: "purchase" },
      lineIds: [{ accountId: new mongoose.Types.ObjectId(String(tdsId)), debit: 0, credit: 6000 }],
    } as any);
    const byJournal = await say(FIN_CREATOR, "Pay ₹51,000 to Sharma Properties from HDFC on 2026-10-15");
    expect(byJournal.body.run.draft).toMatchObject({ tdsMinor: 0, netPaidMinor: 5_100_000 });

    await openDoc("RB-15", alphaVendorId, 60000, 60000);
    const fresh = await say(FIN_CREATOR, "Pay ₹60,000 to Alpha Metals from HDFC on 2026-10-15");
    expect(fresh.body.run.draft).toMatchObject({ mode: "bill_settlement", tdsMinor: 600_000, netPaidMinor: 5_400_000 });
  });

  it("F32: undo gives the bill and the invoice their balance and state back, and keeps a payment made since", async () => {
    const bill = await openDoc("B-1", alphaVendorId, 30000, 30000);
    const pay = await say(FIN_CREATOR, "Pay ₹30,000 to Alpha Metals from HDFC on 2026-10-15");
    const paid = await act(cmdApprovePost, FIN_APPROVER, pay.body.run._id);
    expect(paid.body.run.result.allocations).toMatchObject([{ invoiceId: String(bill._id), settleMinor: 3_000_000, residualBeforeMinor: 3_000_000, paymentStateBefore: "not_paid" }]);
    expect((await act(cmdUndoPost, FIN_APPROVER, pay.body.run._id, { reason: "wrong vendor" })).status).toBe(200);
    expect(await Invoice.findById(bill._id).lean()).toMatchObject({ amountResidual: 30000, paymentState: "not_paid" });

    const inv = await openDoc("INV-1", customerAcmeId, 50000, 50000, { moveType: "out_invoice" });
    const rcpt = await say(FIN_CREATOR, "Received ₹20,000 from Acme Traders into HDFC on 2026-10-15");
    const chosen = await act(cmdAnswerPost, FIN_CREATOR, rcpt.body.run._id, { answers: { settlement: { targetId: `settle:${inv._id}` } } });
    expect(chosen.body.run.draft).toMatchObject({ netMinor: 2_000_000, allocatedMinor: 2_000_000 });
    expect((await act(cmdApprovePost, FIN_CREATOR, rcpt.body.run._id)).status).toBe(200);
    expect(await Invoice.findById(inv._id).lean()).toMatchObject({ amountResidual: 30000, paymentState: "partial" });
    await Invoice.updateOne({ _id: inv._id }, { $set: { amountResidual: 20000 } }); // another 10,000 arrived
    expect((await act(cmdUndoPost, FIN_CREATOR, rcpt.body.run._id, { reason: "bounced" })).status).toBe(200);
    expect(await Invoice.findById(inv._id).lean()).toMatchObject({ amountResidual: 40000, paymentState: "partial" });
  });

  it("COR-18: a foreign bill settles in rupees at its own rate, only in full, and undo restores its own currency", async () => {
    const bill = await openDoc("B-USD", alphaVendorId, 100, 100, { currencyId: "USD", exchangeRate: 85.5 });
    const part = await say(FIN_CREATOR, "Pay ₹5,000 to Alpha Metals from HDFC on 2026-10-15");
    expect((await act(cmdAnswerPost, FIN_CREATOR, part.body.run._id, { answers: { settlement: { targetId: "settle:oldest" } } })).body).toMatchObject({ code: "FX_PART_PAYMENT" });
    const pay = await say(FIN_CREATOR, "Pay ₹8,550 to Alpha Metals from HDFC on 2026-10-15");
    expect(pay.body.outcome, JSON.stringify(pay.body)).toBe("proposed");
    expect((await act(cmdApprovePost, FIN_APPROVER, pay.body.run._id)).status).toBe(200);
    expect(await Invoice.findById(bill._id).lean()).toMatchObject({ amountResidual: 0, paymentState: "paid" });
    expect((await act(cmdUndoPost, FIN_APPROVER, pay.body.run._id, { reason: "wrong vendor" })).status).toBe(200);
    expect(await Invoice.findById(bill._id).lean()).toMatchObject({ amountResidual: 100, paymentState: "not_paid" });
  });

  it("F32: an undo that cannot restore the document rolls the reversal back too", async () => {
    const bill = await openDoc("B-2", alphaVendorId, 30000, 30000);
    const pay = await say(FIN_CREATOR, "Pay ₹30,000 to Alpha Metals from HDFC on 2026-10-15");
    const paid = await act(cmdApprovePost, FIN_APPROVER, pay.body.run._id);
    await Invoice.updateOne({ _id: bill._id }, { $set: { amountResidual: 5000 } });
    const before = await journalCount();
    const undo = await act(cmdUndoPost, FIN_APPROVER, pay.body.run._id, { reason: "x" });
    expect([undo.status, undo.body.code]).toEqual([409, "UNDO_CONFLICT"]);
    expect(await journalCount()).toBe(before);
    expect((await JournalEntry.findById(paid.body.entryIds[0]).lean<any>()).isReversed).not.toBe(true);
  });

  it("F33: a sales user cannot list, open, answer, reject or undo finance runs, nor read statements", async () => {
    await openDoc("B-3", alphaVendorId, 30000, 30000);
    const pay = await say(FIN_CREATOR, "Pay ₹30,000 to Alpha Metals from HDFC on 2026-10-15");
    const id = pay.body.run._id;
    const listAs = async (user: any) => {
      vi.mocked(auth).mockResolvedValue({ user } as any);
      return (await (await cmdListGet(makeReq("/api/v2/commands"))).json()) as any;
    };
    const salesList = await listAs(SALES_USER);
    expect(salesList.runs).toEqual([]);
    expect(salesList.catalog.map((c: any) => c.id)).not.toContain("ask.statement");
    expect((await listAs(FIN_CREATOR)).runs.map((r: any) => r._id)).toContain(id);

    for (const handler of [cmdOneGet, cmdAnswerPost, cmdRejectPost]) {
      expect((await act(handler, SALES_USER, id, { answers: {} })).status).toBe(403);
    }
    expect((await act(cmdApprovePost, FIN_APPROVER, id)).status).toBe(200);
    const undo = await act(cmdUndoPost, SALES_USER, id, { reason: "x" });
    expect([undo.status, undo.body.code]).toEqual([403, "PERMISSION_FORBIDDEN"]);
    expect((await CommandRun.findById(id).lean())?.state).toBe("executed");

    vi.mocked(auth).mockResolvedValue({ user: SALES_USER } as any);
    expect((await agentsAskPost(makeReq("/api/v2/agents/ask", "POST", { question: "What is our net profit?" }))).status).toBe(403);
    expect((await say(FIN_CREATOR, "What is our net profit?")).body.outcome).toBe("executed");
  });

  it("F34: an edit re-previews and never posts, the editor cannot approve it, and edits: {} does not skip PREVIEW_STALE", async () => {
    const pay = await say(FIN_CREATOR, "Paid ₹10,000 rent to Alpha Metals from HDFC on 2026-10-15");
    const id = pay.body.run._id;
    const before = await journalCount();
    const edited = await act(cmdApprovePost, FIN_APPROVER, id, { edits: { amount: 2_000_000 } });
    expect([edited.status, edited.body.outcome, edited.body.run.state, edited.body.entryIds]).toEqual([200, "proposed", "proposed", []]);
    expect(edited.body.run.draft.grossMinor).toBe(2_000_000);
    expect(edited.body.run.preview.hash).not.toBe(pay.body.run.preview.hash);
    expect(await journalCount()).toBe(before);
    expect((await act(cmdApprovePost, FIN_APPROVER, id)).body.code).toBe("SOD_VIOLATION");
    expect((await act(cmdApprovePost, FIN_APPROVER, id, { edits: { nonsense: 1 } })).body.code).toBe("INVALID_EDIT");
    const ok = await act(cmdApprovePost, FIN_CREATOR, id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await jeLines(ok.body.entryIds[0])).at(-1)).toEqual([hdfcId, 0, 20000]);
    expect((await CommandRun.findById(id).lean())?.decision?.edits).toEqual({ amount: 2_000_000 });

    const bill = await openDoc("B-4", alphaVendorId, 30000, 30000);
    const settle = await say(FIN_CREATOR, "Pay ₹30,000 rent to Alpha Metals from HDFC on 2026-10-15");
    await Invoice.updateOne({ _id: bill._id }, { $set: { amountResidual: 0, paymentState: "paid" } });
    const n = await journalCount();
    const stale = await act(cmdApprovePost, FIN_APPROVER, settle.body.run._id, { edits: {} });
    expect([stale.status, stale.body.code]).toEqual([409, "PREVIEW_STALE"]);
    expect(await journalCount()).toBe(n);
    // The refreshed preview is stored, so the run can be reviewed and approved instead of being stuck.
    expect((await CommandRun.findById(settle.body.run._id).lean())?.draft?.mode).toBe("expense_payment");
    expect((await act(cmdApprovePost, FIN_APPROVER, settle.body.run._id)).status).toBe(200);
  });

  it("F35: receipts take TDS only from a TDS phrase, on the gross settled; GST % is never TDS", async () => {
    const receipt = async (tail: string) => {
      const asked = await say(FIN_CREATOR, `Received ₹90,000 from Acme Traders into HDFC ${tail} on 2026-10-15`);
      return act(cmdAnswerPost, FIN_CREATOR, asked.body.run._id, { answers: { bank: { targetId: hdfcId } } });
    };
    expect((await receipt("incl GST 18%")).body.run.draft).toMatchObject({ tdsMinor: 0, netMinor: 9_000_000, unallocatedMinor: 9_000_000 });
    expect((await receipt("less TDS 10%")).body.run.draft).toMatchObject({ tdsMinor: 1_000_000, unallocatedMinor: 10_000_000 });
    expect((await receipt("after 10% TDS")).body.run.draft.tdsMinor).toBe(1_000_000);
    expect((await receipt("incl GST 18% less TDS 10%")).body.run.draft.tdsMinor).toBe(1_000_000);
    expect((await receipt("with no TDS")).body.run.draft.tdsMinor).toBe(0);
    const unknown = await receipt("after TDS");
    expect([unknown.body.outcome, unknown.body.run.questions[0].slot]).toEqual(["asking", "tax"]);
  });

  it("F35: a payment with no purpose asks for the account, and picked ids go through the slot's own filters", async () => {
    const pay = await say(FIN_CREATOR, "Paid ₹10,000 to Alpha Metals from HDFC on 2026-10-15");
    expect([pay.body.outcome, pay.body.run.questions[0].slot]).toEqual(["asking", "account"]);
    const id = pay.body.run._id;
    for (const answers of [
      { account: { targetId: apAccId } }, // control account
      { bank: { targetId: rentAccId } }, // not a bank
      { bank: { text: "619810" } }, // not a bank, typed by code
      { party: { targetId: customerAcmeId } }, // a customer, not a vendor
      { party: { targetId: oid() } }, // no such party
    ]) {
      const bad = await act(cmdAnswerPost, FIN_CREATOR, id, { answers });
      expect(bad.status, JSON.stringify(answers)).toBe(422);
    }
    const good = await act(cmdAnswerPost, FIN_CREATOR, id, { answers: { account: { targetId: rentAccId, label: "Spoofed" } } });
    expect(good.body.outcome).toBe("proposed");
    expect(good.body.run.draft.expenseAccountName).toBe("Rent Expense");
  });

  it("F37: KPI and search answer finance and admin only, and an older run stays closed to sales", async () => {
    const ids: string[] = [];
    for (const text of ["What is our cash balance today?", "Search transactions with Sharma"]) {
      for (const user of [FIN_CREATOR, ADMIN_CREATOR]) {
        const ok = await say(user, text);
        expect([ok.status, ok.body.outcome], text).toEqual([200, "executed"]);
        ids.push(ok.body.run._id);
      }
      const refused = await say(SALES_USER, text);
      expect([refused.status, refused.body.code], text).toEqual([403, "PERMISSION_FORBIDDEN"]);
    }
    expect((await CommandRun.find({ _id: { $in: ids } }).lean()).map((r) => r.frame?.commands?.[0]?.commandId).sort()).toEqual([
      "ask.kpi", "ask.kpi", "ask.search", "ask.search",
    ]);
    for (const id of ids) expect((await act(cmdOneGet, SALES_USER, id)).status).toBe(403);
  });

  it("F37: undo of a grant removes only what that run added", async () => {
    const grant = async (perm: string) => {
      const run = await say(ADMIN_CREATOR, `Grant ${perm} permission to Arjun`);
      const done = await act(cmdApprovePost, ADMIN_APPROVER, run.body.run._id);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      return run.body.run._id as string;
    };
    const undo = async (id: string) => expect((await act(cmdUndoPost, ADMIN_APPROVER, id, { reason: "done" })).status).toBe(200);
    const perms = async () => (await User.findById(FIN_CREATOR.id).lean<{ permissions?: string[] }>())?.permissions;

    await User.updateOne({ _id: FIN_CREATOR.id }, { $set: { permissions: ["finance.ai.policy"] } });
    const first = await grant("finance.close.override");
    await grant("finance.rules.edit"); // granted later
    await undo(first);
    expect(await perms()).toEqual(["finance.ai.policy", "finance.rules.edit"]);
    const audit = await mongoose.connection.collection("doc_audits").findOne({ tenantId: T, action: "permission.grant.undo" });
    expect(audit?.after).toMatchObject({ permissions: ["finance.ai.policy", "finance.rules.edit"] });

    await undo(await grant("finance.ai.policy")); // already held before the grant
    expect(await perms()).toEqual(["finance.ai.policy", "finance.rules.edit"]);
  });

  it("asks clarifying questions instead of 500 when llm.run throws on non-grammar input", async () => {
    const { registerLlmProvider } = await import("@/lib/llm");
    registerLlmProvider({
      id: "azure-openai",
      capabilities: { strictTools: false, files: false, images: false, promptCache: false, batch: false },
      async run() {
        throw new Error("Simulated missing Azure OpenAI configuration");
      },
      async embed() {
        throw new Error("Unused");
      },
    });

    const payVendor = await say(FIN_CREATOR, "pay the vendor");
    expect(payVendor.status).toBe(200);
    expect(payVendor.body.outcome).toBe("asking");
    expect(payVendor.body.run.questions.length).toBeGreaterThan(0);

    const writeOff = await say(FIN_CREATOR, "Write off inventory worth 10 lakh");
    expect(writeOff.status).toBe(200);
    expect(writeOff.body.outcome).toBe("asking");
    expect(writeOff.body.run.questions[0].slot).toBe("__command");

    const picked = await act(cmdAnswerPost, FIN_CREATOR, writeOff.body.run._id, {
      answers: { __command: { targetId: "fin.accrual.create" } },
    });
    expect(picked.status).toBe(200);
    expect(picked.body.outcome).toBe("asking");
    expect(picked.body.run.resolutions.find((r: any) => r.slot === "amount")?.value).toBe(100_000_000);
  });
});
