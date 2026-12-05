import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

process.env.MONGODB_URI = "mongodb://localhost:27017/aupulens_test_route_account_lifecycle";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import JournalEntry from "@/models/finance/JournalEntry";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const URL = "http://localhost/api/finance/accounting/accounts";
const T = "lifecycle-t1";
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });

let POST: typeof import("@/app/api/finance/accounting/accounts/route").POST;
let PATCH: typeof import("@/app/api/finance/accounting/accounts/[id]/route").PATCH;
let DELETE: typeof import("@/app/api/finance/accounting/accounts/[id]/route").DELETE;
let TYPE_POST: typeof import("@/app/api/finance/accounting/account-types/route").POST;

async function postedJournal(lines: { accountId: unknown; debit?: number; credit?: number }[]) {
  return JournalEntry.create({
    tenantId: T,
    header: { name: `JV/${new mongoose.Types.ObjectId()}`, date: new Date("2026-06-01"), journalType: "general" },
    status: "posted",
    voucherStatus: "posted",
    lineIds: lines.map((l) => ({ debit: 0, credit: 0, ...l })),
  });
}

describe("account lifecycle rules on the accounts API (ACC-03, AT-11..AT-18)", () => {
  beforeAll(async () => {
    await mongoose.connect(process.env.MONGODB_URI!);
    await Promise.all([Account.init(), AccountType.init(), JournalEntry.init()]);
    ({ POST } = await import("@/app/api/finance/accounting/accounts/route"));
    ({ PATCH, DELETE } = await import("@/app/api/finance/accounting/accounts/[id]/route"));
    ({ POST: TYPE_POST } = await import("@/app/api/finance/accounting/account-types/route"));
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  afterEach(async () => {
    await Promise.all([Account.deleteMany({}), AccountType.deleteMany({}), JournalEntry.deleteMany({})]);
    vi.mocked(auth).mockReset();
  });

  const type = (segment: string, name = segment) => AccountType.create({ tenantId: T, name, segment, createdBy: new mongoose.Types.ObjectId() });
  const post = (body: unknown) => POST(makeRequest(URL, { method: "POST", body: JSON.stringify(body) }));
  const patch = (id: unknown, body: unknown) => PATCH(makeRequest(`${URL}/${id}`, { method: "PATCH", body: JSON.stringify(body) }), params(id));

  it("AT-11 creating an account with no class is rejected; a type that implies one stores the class", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const none = await post({ accountName: "Mystery" });
    expect(none.status).toBe(400);
    expect((await none.json()).code).toBe("ACCOUNT_CLASS_REQUIRED");

    const expense = await type("Expense");
    const res = await post({ accountName: "Courier Expense", accountType: expense._id });
    expect(res.status).toBe(201);
    expect((await res.json()).account.accountClass).toBe("other_expense");
  });

  it("AT-12 an account type id that does not exist is rejected", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const res = await post({ accountName: "X", accountType: new mongoose.Types.ObjectId() });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ACCOUNT_TYPE");
  });

  it("AT-13 an account type with segment Banana is rejected", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const res = await TYPE_POST(makeRequest(`${URL}-types`, { method: "POST", body: JSON.stringify({ name: "Fruit", segment: "Banana" }) }));
    expect(res.status).toBe(400);
  });

  it("AT-15 class cannot change from expense to equity after postings", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const acc = await Account.create({ tenantId: T, accountName: "Rent", accountClass: "other_expense" });
    const bank = await Account.create({ tenantId: T, accountName: "HDFC", accountClass: "bank" });
    await postedJournal([{ accountId: acc._id, debit: 100 }, { accountId: bank._id, credit: 100 }]);
    const res = await patch(acc._id, { accountClass: "share_capital" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CLASS_LOCKED");
  });

  it("AT-16 deleting an account with postings is rejected and the lines stay", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const acc = await Account.create({ tenantId: T, accountName: "Courier", accountClass: "other_expense" });
    const bank = await Account.create({ tenantId: T, accountName: "HDFC", accountClass: "bank" });
    await postedJournal([{ accountId: acc._id, debit: 1900 }, { accountId: bank._id, credit: 1900 }]);
    const res = await DELETE(makeRequest(`${URL}/${acc._id}`, { method: "DELETE" }), params(acc._id));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ACCOUNT_HAS_LINES");
    expect(await Account.exists({ _id: acc._id })).toBeTruthy();
  });

  it("deactivating an account with a balance is rejected", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const acc = await Account.create({ tenantId: T, accountName: "Rent", accountClass: "other_expense" });
    const bank = await Account.create({ tenantId: T, accountName: "HDFC", accountClass: "bank" });
    await postedJournal([{ accountId: acc._id, debit: 100 }, { accountId: bank._id, credit: 100 }]);
    const res = await patch(acc._id, { isActive: false });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ACCOUNT_HAS_BALANCE");
  });

  it("AT-17 a locked system account cannot be unlocked; renaming it still works", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const ar = await Account.create({ tenantId: T, accountName: "Accounts Receivable", accountClass: "trade_receivable", isLocked: true });
    await patch(ar._id, { isLocked: false });
    expect((await Account.findById(ar._id).lean())!.isLocked).toBe(true);
    const renamed = await patch(ar._id, { accountName: "Debtors" });
    expect(renamed.status).toBe(200);
  });

  it("AT-18 PATCH ignores tenantId, _id and createdBy", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession(T));
    const acc = await Account.create({ tenantId: T, accountName: "Rent", accountClass: "other_expense" });
    const res = await patch(acc._id, { tenantId: "other", _id: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId(), description: "office" });
    expect(res.status).toBe(200);
    const after = (await Account.findById(acc._id).lean())!;
    expect(after.tenantId).toBe(T);
    expect(after.createdBy).toBeUndefined();
    expect(after.description).toBe("office");
  });
});
