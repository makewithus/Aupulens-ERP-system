/**
 * MA-7: journal-entry approval and validation stamps (`approvalDetails`, `ledgerUpdatedAt`, `validatedAt`,
 * `validatedBy`) are server-owned. POST and PATCH ignore them from the client, including dotted paths; the voucher
 * transitions, quick-post and posting still stamp them. Real disposable MongoDB (standalone is enough); only auth and
 * the AI-runtime event emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma7-journal-audit";
const USER = new mongoose.Types.ObjectId().toString();
const FORGER = new mongoose.Types.ObjectId().toString();
const OLD = "2020-01-01T00:00:00.000Z";
const FORGED = {
  approvalDetails: { approvedBy: FORGER, approvedAt: OLD },
  ledgerUpdatedAt: OLD,
  validatedAt: OLD,
  validatedBy: FORGER,
};

let lines: object[];
const entry = (extra: object = {}) => ({ header: { date: new Date().toISOString(), journalType: "general" }, lineIds: lines, ...extra });
const post = async (body: object) => {
  const { POST } = await import("@/app/api/finance/journal-entries/route");
  return POST(makeRequest("http://localhost/api/finance/journal-entries", { method: "POST", body: JSON.stringify(body) }));
};
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/journal-entries/[id]/route");
  return PATCH(makeRequest(`http://localhost/api/finance/journal-entries/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
};
const load = async (id: unknown) => (await JournalEntry.findById(id).lean()) as any;
const createDraft = async () => (await (await post(entry())).json())._id;
const recent = (value: unknown) => Date.now() - new Date(value as string).getTime() < 60_000;

describe.skipIf(!run)("journal entry audit stamps are server-owned (MA-7)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await JournalEntry.init();
    const account = (code: string, account_type: string, internal_group: string) =>
      Account.create({ tenantId: T, code, name: `Acc ${code}`, account_type, internal_group, createdBy: USER });
    const expense = await account("6000", "expense", "expense");
    const cash = await account("1000", "asset_cash", "asset");
    lines = [
      { accountId: String(expense._id), label: "Rent", debit: 100, credit: 0 },
      { accountId: String(cash._id), label: "Rent", debit: 0, credit: 100 },
    ];
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
  }, 60_000);

  afterEach(async () => {
    await JournalEntry.deleteMany({ tenantId: T });
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("POST ignores forged stamps on a draft", async () => {
    const res = await post(entry(FORGED));
    expect(res.status).toBe(200);
    const saved = await load((await res.json())._id);
    expect(saved.approvalDetails?.approvedBy ?? null).toBeNull();
    expect(saved.validatedAt ?? null).toBeNull();
    expect(saved.validatedBy ?? null).toBeNull();
    expect(saved.ledgerUpdatedAt ?? null).toBeNull();
  });

  it("POST of a posted entry stamps it now, not with the client's dates", async () => {
    const res = await post(entry({ ...FORGED, status: "posted" }));
    expect(res.status).toBe(200);
    const saved = await load((await res.json())._id);
    expect(saved.voucherStatus).toBe("posted");
    expect(recent(saved.ledgerUpdatedAt)).toBe(true);
    expect(recent(saved.validatedAt)).toBe(true);
    expect(saved.approvalDetails?.approvedBy ?? null).toBeNull();
  });

  it("PATCH on a draft can't set the stamps, including through dotted paths", async () => {
    const id = await createDraft();
    const res = await patch(id, { ...FORGED, "approvalDetails.approvedBy": FORGER, "approvalDetails.approvedAt": OLD, narration: "edited" });
    expect(res.status).toBe(200);
    const saved = await load(id);
    expect(saved.approvalDetails?.approvedBy ?? null).toBeNull();
    expect(saved.validatedAt ?? null).toBeNull();
    expect(saved.validatedBy ?? null).toBeNull();
    expect(saved.ledgerUpdatedAt ?? null).toBeNull();
  });

  it("quick-post stamps now and the acting user, not the client's values", async () => {
    const id = await createDraft();
    expect((await patch(id, { ...FORGED, status: "posted" })).status).toBe(200);
    const saved = await load(id);
    expect(saved).toMatchObject({ status: "posted", voucherStatus: "posted" });
    expect(recent(saved.ledgerUpdatedAt)).toBe(true);
    expect(recent(saved.validatedAt)).toBe(true);
    expect(String(saved.validatedBy)).toBe(USER);
  });

  it("validate → approve → post still records the acting user and the server's times", async () => {
    const id = await createDraft();
    expect((await patch(id, { voucherStatus: "validated", ...FORGED })).status).toBe(200);
    let saved = await load(id);
    expect(String(saved.validatedBy)).toBe(USER);
    expect(recent(saved.validatedAt)).toBe(true);

    // AT-22 (ACC-05): the approver must be someone other than the creator
    const APPROVER = new mongoose.Types.ObjectId().toString();
    vi.mocked(auth).mockResolvedValue({ user: { id: APPROVER, tenantId: T, role: "finance" } } as any);
    expect((await patch(id, { voucherStatus: "approved", ...FORGED })).status).toBe(200);
    saved = await load(id);
    expect(String(saved.approvalDetails.approvedBy)).toBe(APPROVER);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
    expect(recent(saved.approvalDetails.approvedAt)).toBe(true);

    expect((await patch(id, { voucherStatus: "posted", ...FORGED })).status).toBe(200);
    saved = await load(id);
    expect(saved).toMatchObject({ status: "posted", voucherStatus: "posted" });
    expect(recent(saved.ledgerUpdatedAt)).toBe(true);
  });

  it("reject records the reviewer and re-draft clears the stamps", async () => {
    const id = await createDraft();
    expect((await patch(id, { voucherStatus: "validated" })).status).toBe(200);
    expect((await patch(id, { voucherStatus: "pending_approval" })).status).toBe(200);
    expect((await patch(id, { voucherStatus: "rejected", rejectionReason: "wrong account", ...FORGED })).status).toBe(200);
    let saved = await load(id);
    expect(String(saved.approvalDetails.rejectedBy)).toBe(USER);
    expect(saved.approvalDetails.reason).toBe("wrong account");
    expect(saved.approvalDetails.approvedBy ?? null).toBeNull();

    expect((await patch(id, { voucherStatus: "draft", ...FORGED })).status).toBe(200);
    saved = await load(id);
    expect(saved.validatedAt ?? null).toBeNull();
    expect(saved.validatedBy ?? null).toBeNull();
    expect(saved.approvalDetails?.rejectedBy ?? null).toBeNull();
  });
});
