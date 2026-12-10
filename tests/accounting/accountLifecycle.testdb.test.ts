/**
 * ACC-03 acceptance tests AT-11..AT-18 (PRD §66.7) on a real disposable MongoDB, through the finance
 * accounts API. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import JournalEntry from "@/models/finance/JournalEntry";
import { buildPostedJournalReport } from "@/lib/accounting/reports";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc03";
const USER = new mongoose.Types.ObjectId().toString();
const BASE = "http://localhost/api/finance/accounting/accounts";

type Routes = typeof import("@/app/api/finance/accounting/accounts/route");
type IdRoutes = typeof import("@/app/api/finance/accounting/accounts/[id]/route");
type TypeRoutes = typeof import("@/app/api/finance/accounting/account-types/route");
let routes: Routes;
let idRoutes: IdRoutes;
let typeRoutes: TypeRoutes;

const as = (role = "finance") => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role } } as any);
const json = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
const create = (body: object) => routes.POST(makeRequest(BASE, json(body)));
const patch = (id: unknown, body: object) =>
  idRoutes.PATCH(makeRequest(`${BASE}/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
const remove = (id: unknown) =>
  idRoutes.DELETE(makeRequest(`${BASE}/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id: String(id) }) });

let n = 0;
const post = (lines: { accountId: unknown; debit?: number; credit?: number }[], status = "posted") =>
  JournalEntry.collection.insertOne({
    tenantId: T, status, header: { name: `JV-ACC03-${++n}`, date: new Date(), journalType: "general" },
    lineIds: lines.map((l) => ({ accountId: new mongoose.Types.ObjectId(String(l.accountId)), debit: l.debit ?? 0, credit: l.credit ?? 0 })),
  });

describe.skipIf(!run)("Account lifecycle through the API (ACC-03, AT-11..18)", () => {
  let expenseType: mongoose.Types.ObjectId;
  let cash: mongoose.Types.ObjectId;

  beforeAll(async () => {
    await connectDB();
    routes = await import("@/app/api/finance/accounting/accounts/route");
    idRoutes = await import("@/app/api/finance/accounting/accounts/[id]/route");
    typeRoutes = await import("@/app/api/finance/accounting/account-types/route");
    expenseType = (await AccountType.create({ tenantId: T, name: "Expense", segment: "Expense", createdBy: USER }))._id;
    cash = (await Account.create({ tenantId: T, accountName: "Cash", accountCode: "110110", accountClass: "cash" }))._id;
  });
  afterEach(async () => {
    vi.mocked(auth).mockReset();
    await Account.deleteMany({ tenantId: T, _id: { $ne: cash } });
    await JournalEntry.deleteMany({ tenantId: T });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("AT-11: an account with no class and no type is rejected with ACCOUNT_CLASS_REQUIRED", async () => {
    as();
    const res = await create({ accountName: "Mystery" });
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("ACCOUNT_CLASS_REQUIRED");
    expect(await Account.countDocuments({ tenantId: T, accountName: "Mystery" })).toBe(0);
  });

  it("AC-COA-AD-02: an account with no taxonomy is refused with the classification proposal, and classify returns it", async () => {
    as();
    const res = await create({ accountName: "Zoom subscription" });
    expect(res.status).toBe(422);
    expect((await res.json()).proposal).toMatchObject({ element: "EXPENSE", traditionalClass: "NOMINAL", statementLines: { "IN-S3-DIV2": "PL.IV.g" } });
    expect(await Account.countDocuments({ tenantId: T, accountName: "Zoom subscription" })).toBe(0);

    const classify = await import("@/app/api/v1/coa/accounts/[id]/classify/route");
    const zoom = await Account.create({ tenantId: T, accountName: "Zoom subscription", accountClass: "other_expense" });
    const call = (id: unknown) => classify.POST(makeRequest(`http://localhost/api/v1/coa/accounts/${id}/classify`, json({})), { params: Promise.resolve({ id: String(id) }) });
    const body = await (await call(zoom._id)).json();
    expect(body.data.proposal).toMatchObject({ subtype: "OTHER_EXPENSE", statementLines: { "IN-S3-DIV2": "PL.IV.g" } });
    expect(body.data.proposal.confidence).toBeGreaterThan(0);
    expect(body.data.current.accountClass).toBe("other_expense");
    const other = await Account.collection.insertOne({ tenantId: "tenant-other", accountName: "Zoom", accountClass: "other_expense" });
    expect((await call(other.insertedId)).status).toBe(404);
    await Account.collection.deleteOne({ _id: other.insertedId });
  });

  it("AT-12: an accountType id that does not exist (or belongs to another workspace) is rejected", async () => {
    as();
    const foreign = await AccountType.create({ tenantId: "tenant-other", name: "Expense", segment: "Expense", createdBy: USER });
    for (const accountType of [new mongoose.Types.ObjectId(), foreign._id, "not-an-id"]) {
      const res = await create({ accountName: "Ghost", accountType });
      expect(res.status).toBe(422);
    }
    expect(await Account.countDocuments({ tenantId: T, accountName: "Ghost" })).toBe(0);
  });

  it('AT-13 / ACC-02: custom AccountType creation is retired (410 USER_TYPES_RETIRED)', async () => {
    as();
    const res = await typeRoutes.POST(makeRequest("http://localhost/api/finance/accounting/account-types", json({ name: "Fruit", segment: "Banana" })));
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe("USER_TYPES_RETIRED");
    expect(await AccountType.countDocuments({ tenantId: T, name: "Fruit" })).toBe(0);
  });

  it("AT-14: a new Expense account shows in the trial balance under Expenses with its name and code", async () => {
    as();
    const res = await create({ accountName: "Courier Charges", accountCode: "610410", accountType: expenseType });
    expect(res.status).toBe(201);
    const { account } = await res.json();
    expect(account).toMatchObject({ accountClass: "other_expense", classSource: "inferred_type", internal_group: "expense" });
    await post([{ accountId: account._id, debit: 500 }, { accountId: cash, credit: 500 }]);
    const tb = await buildPostedJournalReport({ tenantId: T });
    const row = Object.values(tb.expense.accounts).find((a) => a.id === String(account._id));
    expect(row).toMatchObject({ name: "Courier Charges", code: "610410", debit: 500 });
    expect(tb.totals.debit).toBe(tb.totals.credit);
  });

  it("rejects a code outside the class's block, or one that is not 6 digits (CODE_OUT_OF_RANGE)", async () => {
    as();
    for (const accountCode of ["110410", "6104", "61041A"]) {
      const res = await create({ accountName: `Bad code ${accountCode}`, accountCode, accountClass: "other_expense" });
      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("CODE_OUT_OF_RANGE");
    }
  });

  it("a parent must be a group account of the same statement group (PARENT_INVALID)", async () => {
    as();
    const expenses = await Account.create({ tenantId: T, accountName: "Expenses", accountClass: "group" });
    await Account.create({ tenantId: T, accountName: "Rent", accountClass: "other_expense", parentAccountId: expenses._id });
    expect((await create({ accountName: "Office", accountClass: "other_expense", parentAccountId: expenses._id })).status).toBe(201);
    for (const parentAccountId of [cash, expenses._id]) {
      const res = await create({ accountName: "Loan", accountClass: "borrowing", parentAccountId });
      expect((await res.json()).code).toBe("PARENT_INVALID");
    }
  });

  it("AT-15: changing the class from Expense to Equity after postings is rejected with CLASS_LOCKED", async () => {
    as();
    const { account } = await (await create({ accountName: "Rent", accountClass: "other_expense" })).json();
    // before postings a class change is allowed and moves the statement group with it
    let res = await patch(account._id, { accountClass: "employee_cost" });
    expect(res.status).toBe(200);
    expect((await res.json()).account).toMatchObject({ accountClass: "employee_cost", element: "EXPENSE" });

    await post([{ accountId: account._id, debit: 100 }, { accountId: cash, credit: 100 }]);
    res = await patch(account._id, { accountClass: "share_capital" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CLASS_LOCKED");
    const equityType = await AccountType.create({ tenantId: T, name: "Equity", segment: "Equity", createdBy: USER });
    res = await patch(account._id, { accountType: equityType._id });
    expect((await res.json()).code).toBe("CLASS_LOCKED");
    expect((await Account.findById(account._id).lean())?.accountClass).toBe("employee_cost");
  });

  it("AT-16: deleting an account with postings is rejected with ACCOUNT_HAS_LINES and the trial balance stays balanced", async () => {
    as();
    const { account } = await (await create({ accountName: "Fuel", accountClass: "other_expense" })).json();
    await post([{ accountId: account._id, debit: 250 }, { accountId: cash, credit: 250 }]);
    const res = await remove(account._id);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ACCOUNT_HAS_LINES");
    const tb = await buildPostedJournalReport({ tenantId: T });
    expect(tb.totals.debit).toBe(250);
    expect(tb.totals.credit).toBe(250);

    const draftOnly = (await (await create({ accountName: "Draft only", accountClass: "other_expense" })).json()).account;
    await post([{ accountId: draftOnly._id, debit: 1 }, { accountId: cash, credit: 1 }], "draft");
    expect((await remove(draftOnly._id)).status).toBe(409);

    const unused = (await (await create({ accountName: "Unused", accountClass: "other_expense" })).json()).account;
    expect((await remove(unused._id)).status).toBe(200);
  });

  it("AT-17: unlocking a locked system account is rejected for every role", async () => {
    const locked = await Account.create({ tenantId: T, accountName: "Retained Earnings", accountClass: "retained_earnings", isLocked: true });
    for (const role of ["finance", "admin", "master-admin"]) {
      as(role);
      const res = await patch(locked._id, { isLocked: false });
      expect(res.status).toBe(403);
    }
    expect((await Account.findById(locked._id).lean())?.isLocked).toBe(true);
    as();
    expect((await patch(locked._id, { accountClass: "reserves" })).status).toBe(409);
    // renaming stays allowed (§67.2 isSystem: name editable, class locked)
    expect((await patch(locked._id, { accountName: "Retained earnings (surplus)", isLocked: true })).status).toBe(200);
  });

  it("AT-18: PATCH of tenantId, _id, createdBy and derived fields is ignored with 200", async () => {
    as();
    const { account } = await (await create({ accountName: "Stationery", accountClass: "other_expense" })).json();
    const before = await Account.findById(account._id).lean();
    const otherId = new mongoose.Types.ObjectId();
    const res = await patch(account._id, {
      tenantId: "tenant-evil", _id: otherId, createdBy: otherId, normalBalance: "CREDIT", manualPosting: "BLOCKED",
      firstPostedAt: new Date(), classSource: "explicit", description: "pens",
    });
    expect(res.status).toBe(200);
    const after = await Account.findById(account._id).lean();
    expect(after).toMatchObject({ tenantId: T, normalBalance: "DEBIT", manualPosting: "ALLOWED", description: "pens" });
    expect(String(after?.createdBy)).toBe(String(before?.createdBy));
    expect(after?.firstPostedAt).toBeUndefined();
    expect(await Account.exists({ _id: otherId })).toBeNull();
  });

  it("deactivates any time (warning when the balance is not zero); archives only at a zero balance", async () => {
    as();
    const { account } = await (await create({ accountName: "Internet", accountClass: "other_expense" })).json();
    await post([{ accountId: account._id, debit: 80 }, { accountId: cash, credit: 80 }]);
    let res = await patch(account._id, { isActive: false });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.account).toMatchObject({ isActive: false, status: "inactive" });
    expect(body.warning).toMatch(/80/);
    res = await patch(account._id, { status: "archived" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ACCOUNT_HAS_BALANCE");
  });

  it("GET no longer re-seeds the chart", async () => {
    as();
    const res = await routes.GET(makeRequest(`${BASE}?view=all`));
    expect(res.status).toBe(200);
    expect(await Account.countDocuments({ tenantId: T })).toBe(1);
  });

  it("COA-05b Gate 1: syncs code/accountCode & name/accountName and enforces cross-pair code uniqueness", async () => {
    as();
    await Account.create({ tenantId: T, code: "619110", name: "Legacy Misc Expense", accountClass: "other_expense", createdBy: USER });
    const dup = await create({ accountName: "New Misc Expense", accountCode: "619110", accountClass: "other_expense" });
    expect(dup.status).toBe(400);
    expect((await dup.json()).code).toBe("DUPLICATE_CODE");

    const ok = await create({ accountName: "Postage & Courier", accountCode: "619120", accountClass: "other_expense" });
    expect(ok.status).toBe(201);
    const { account } = await ok.json();
    expect(account).toMatchObject({ name: "Postage & Courier", accountName: "Postage & Courier", code: "619120", accountCode: "619120" });

    const patched = await patch(account._id, { accountName: "Courier & Freight", accountCode: "619130" });
    expect(patched.status).toBe(200);
    const { account: after } = await patched.json();
    expect(after).toMatchObject({ name: "Courier & Freight", accountName: "Courier & Freight", code: "619130", accountCode: "619130" });
  });
});
