/**
 * SEC-01 (FTG pp. 55, 57, 60; D43): hash-chained doc_audits, chain verifier + daily job (tampered row detected),
 * chain rows on postings / reversals / COA / proposal decisions, G6 SoD (manual journal and proposal) and the
 * finance permissions. Real disposable MongoDB; skipped unless QA_RUN_DB_TESTS=1. No model calls.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import DocumentAudit, { AuditChainHead } from "@/models/shared/DocumentAudit";
import { appendAudit, runAuditChainJob, verifyAuditChain } from "@/lib/audit/chain";
import { auditHash, canonicalJSON } from "@/lib/audit/hash";
import { createPostedJournalEntry, reverseJournal } from "@/lib/accounting/posting";
import { decideProposal, propose } from "@/lib/agents/proposals";
import { updatePolicy } from "@/lib/agents/autonomy";
import { hasPermission, permissionsFor } from "@/lib/platform/access/permissions";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-sec01";
const U1 = new mongoose.Types.ObjectId().toString();
const U2 = new mongoose.Types.ObjectId().toString();
const as = (id: string, role = "finance") => vi.mocked(auth).mockResolvedValue({ user: { id, tenantId: T, role } } as any);

describe("SEC-01 hashing and permissions (pure)", () => {
  it("canonical JSON ignores key order, empty objects and undefined; ObjectIds and dates become strings", () => {
    const id = new mongoose.Types.ObjectId();
    const d = new Date("2026-12-13T00:00:00Z");
    expect(canonicalJSON({ b: 1, a: { y: d, x: id }, e: {}, u: undefined })).toBe(`{"a":{"x":"${id.toHexString()}","y":"2026-12-13T00:00:00.000Z"},"b":1}`);
    expect(auditHash("0", { tenantId: "t", action: "a" })).not.toBe(auditHash("1", { tenantId: "t", action: "a" }));
  });

  it("maps roles to finance permissions; User.permissions can add, never unknown strings", () => {
    expect(permissionsFor("admin")).toEqual(["finance.ai.policy", "finance.coa.edit", "finance.rules.edit", "finance.close.override"]);
    expect(permissionsFor("finance")).toEqual(["finance.coa.edit"]);
    expect(permissionsFor("sales", ["finance.close.override", "root"])).toEqual(["finance.close.override"]);
    expect(hasPermission({ role: "finance" }, "finance.ai.policy")).toBe(false);
  });
});

describe.skipIf(!runDb)("SEC-01 audit chain, G6 and permissions (DB)", () => {
  let cash: string, rent: string;
  const line = (accountId: string, debit: number, credit: number) => ({ accountId, debit, credit, label: "t" });

  beforeAll(async () => {
    await connectDB();
    await Promise.all([JournalEntry.init(), DocumentAudit.init(), AuditChainHead.init()]);
    const mk = async (accountName: string, accountClass: string) => String((await Account.create({ tenantId: T, accountName, accountClass }))._id);
    cash = await mk("Main Cash", "cash");
    rent = await mk("Rent", "other_expense");
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("chains every row per tenant (seq 1.., prevHash = previous hash) and verifies, also concurrently", async () => {
    const oid = () => new mongoose.Types.ObjectId();
    await appendAudit({ tenantId: T, objectType: "test", objectId: oid(), action: "a", before: { x: 1 }, after: { x: 2 } });
    await Promise.all(Array.from({ length: 8 }, () => appendAudit({ tenantId: T, objectType: "test", objectId: oid(), action: "b" })));
    const rows = await DocumentAudit.find({ tenantId: T }).sort({ seq: 1 }).lean();
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let i = 1; i < rows.length; i++) expect(rows[i].prevHash).toBe(rows[i - 1].hash);
    expect(await verifyAuditChain(T)).toMatchObject({ ok: true, checked: 9, headSeq: 9 });
    await expect(DocumentAudit.updateOne({ tenantId: T, seq: 1 }, { $set: { reason: "x" } })).rejects.toThrow(/append-only/);
  });

  it("posting and reversal write chain rows in the posting transaction", async () => {
    const before = (await AuditChainHead.findById(T).lean())?.seq ?? 0;
    const je = await createPostedJournalEntry({ tenantId: T, voucherType: "journal", origin: "manual", createdBy: U1, header: { date: new Date("2026-12-05"), journalType: "general" }, lineIds: [line(rent, 1500.5, 0), line(cash, 0, 1500.5)] } as any);
    await reverseJournal(T, je._id, { date: new Date("2026-12-06"), ref: "mistake", createdBy: U1 });
    const rows = await DocumentAudit.find({ tenantId: T, docType: "journal_entry" }).sort({ seq: 1 }).lean<any[]>();
    expect(rows.map((r) => r.action)).toEqual(["post", "reverse"]);
    expect(rows[0]).toMatchObject({ docId: je._id, toState: "posted", actor: { kind: "user", id: U1 }, after: { debitMinor: 150050, creditMinor: 150050, lineCount: 2 } });
    expect(rows[1].after.reversedEntryId).toEqual(je._id);
    expect((await AuditChainHead.findById(T).lean())!.seq).toBe(before + 2);
    expect((await verifyAuditChain(T)).ok).toBe(true);
  });

  it("COA create / update / delete write before and after; PATCH needs finance.coa.edit", async () => {
    const routes = await import("@/app/api/finance/accounting/accounts/route");
    const idRoutes = await import("@/app/api/finance/accounting/accounts/[id]/route");
    as(U1);
    const res = await routes.POST(makeRequest("http://localhost/api/finance/accounting/accounts", { method: "POST", body: JSON.stringify({ name: "Office Rent", accountClass: "other_expense" }) }) as any);
    expect(res.status).toBe(201);
    const { account } = await res.json();
    const ctx = { params: Promise.resolve({ id: String(account._id) }) };
    as(U2, "sales");
    expect((await idRoutes.PATCH(makeRequest("http://x", { method: "PATCH", body: JSON.stringify({ name: "Rent HQ" }) }) as any, ctx)).status).toBe(403);
    as(U1);
    expect((await idRoutes.PATCH(makeRequest("http://x", { method: "PATCH", body: JSON.stringify({ name: "Rent HQ" }) }) as any, ctx)).status).toBe(200);
    expect((await idRoutes.DELETE(makeRequest("http://x", { method: "DELETE" }) as any, ctx)).status).toBe(200);
    const rows = await DocumentAudit.find({ tenantId: T, docType: "account", docId: account._id }).sort({ seq: 1 }).lean<any[]>();
    expect(rows.map((r) => r.action)).toEqual(["create", "update", "delete"]);
    expect(rows[1]).toMatchObject({ before: { name: "Office Rent" }, after: { name: "Rent HQ" }, actor: { kind: "user", id: U1 } });
  });

  it("G6: the creator approving their own manual journal gets SOD_VIOLATION; a second user succeeds", async () => {
    const routes = await import("@/app/api/finance/journal-entries/route");
    const idRoutes = await import("@/app/api/finance/journal-entries/[id]/route");
    as(U1);
    const created = await (await routes.POST(makeRequest("http://localhost/api/finance/journal-entries", {
      method: "POST",
      body: JSON.stringify({ header: { journalType: "general", date: "2026-12-05" }, lineIds: [line(rent, 100, 0), line(cash, 0, 100)], voucherStatus: "pending_approval", approvalRequired: true }),
    }) as any)).json();
    const patch = () => idRoutes.PATCH(makeRequest("http://x", { method: "PATCH", body: JSON.stringify({ voucherStatus: "approved" }) }) as any, { params: Promise.resolve({ id: String(created._id) }) });
    const own = await patch();
    expect(own.status).toBe(403);
    expect((await own.json()).code).toBe("SOD_VIOLATION");
    as(U2);
    expect((await patch()).status).toBe(200);
  });

  it("G6: the requester cannot approve their own proposal and an agent never approves; another user can", async () => {
    const mk = () => propose({ tenantId: T, agentId: "aupulens", kind: "message_draft", params: { channel: "email", to: "a@b.c", subject: "s", body: "b" }, subject: { type: "party", id: "p1", label: "P" }, preview: { summary: "Draft a reply" }, requestedBy: U1 });
    const { proposal } = await mk();
    const asUser = (id: string) => ({ kind: "user" as const, id, role: "admin" });
    await expect(decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: asUser(U1) })).rejects.toMatchObject({ code: "SOD_VIOLATION", status: 403 });
    await expect(decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: { kind: "agent", id: "aupulens", role: "admin" } as any })).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    const { proposal: done } = await decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: asUser(U2) });
    expect(["confirmed", "executed"]).toContain(done.status);
    expect(await DocumentAudit.exists({ tenantId: T, docType: "proposal", docId: proposal._id, action: "approve" })).toBeTruthy();
  });

  it("AI policy changes need finance.ai.policy (admin)", async () => {
    await expect(updatePolicy(T, "tenant", { enabled: true }, { kind: "user", id: U1, role: "finance" })).rejects.toMatchObject({ status: 403 });
  });

  it("verifier and the daily job detect a tampered row and a removed row", async () => {
    expect((await verifyAuditChain(T)).ok).toBe(true);
    const victim = await DocumentAudit.findOne({ tenantId: T, docType: "journal_entry" }).lean<any>();
    // Bypass the append-only hook, as someone with database access would.
    await DocumentAudit.collection.updateOne({ _id: victim._id }, { $set: { "after.debitMinor": 1 } });
    expect(await verifyAuditChain(T)).toMatchObject({ ok: false, brokenAt: victim.seq, reason: "row content does not match its hash" });
    const job = await runAuditChainJob({ tenantIds: [T] });
    expect(job.broken).toEqual([`${T}@${victim.seq}`]);
    expect(await AiAttentionItem.findOne({ tenantId: T, dedupeKey: "books-health-monitor:audit_chain" }).lean()).toMatchObject({ severity: "critical", status: "open", module: "finance" });

    await DocumentAudit.collection.updateOne({ _id: victim._id }, { $set: { "after.debitMinor": victim.after.debitMinor } });
    expect((await verifyAuditChain(T)).ok).toBe(true);
    await runAuditChainJob({ tenantIds: [T] });
    expect((await AiAttentionItem.findOne({ tenantId: T, dedupeKey: "books-health-monitor:audit_chain" }).lean())!.status).toBe("auto_resolved");

    await DocumentAudit.collection.deleteOne({ tenantId: T, seq: 2 });
    expect(await verifyAuditChain(T)).toMatchObject({ ok: false, brokenAt: 2, reason: "missing row" });
  });
});
