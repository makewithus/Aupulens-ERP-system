import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

process.env.MONGODB_URI = "mongodb://localhost:27017/aupulens_test_route_bank_accounts";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import BankAccount from "@/models/finance/BankAccount";
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import "@/models/auth/User";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const URL = "http://localhost/api/finance/accounting/bank-accounts";

let GET: typeof import("@/app/api/finance/accounting/bank-accounts/route").GET;
let POST: typeof import("@/app/api/finance/accounting/bank-accounts/route").POST;

describe("bank-accounts CRUD route", () => {
  beforeAll(async () => {
    await mongoose.connect(process.env.MONGODB_URI!);
    await BankAccount.init();
    await Account.init();
    await AccountType.init();
    ({ GET, POST } = await import("@/app/api/finance/accounting/bank-accounts/route"));
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  afterEach(async () => {
    await BankAccount.deleteMany({});
    await Account.deleteMany({});
    await AccountType.deleteMany({});
    vi.mocked(auth).mockReset();
  });

  it("GET returns 401 without a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    const res = await GET(makeRequest(URL));
    expect(res.status).toBe(401);
  });

  it("POST returns 401 without a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as any);
    const res = await POST(makeRequest(URL, { method: "POST", body: JSON.stringify({ accountName: "X", currency: "INR" }) }));
    expect(res.status).toBe(401);
  });

  it("ACC-02: creates a bank GL account by accountClass ('bank') directly when no AccountType rows exist", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession("route-t1"));
    const res = await POST(
      makeRequest(URL, { method: "POST", body: JSON.stringify({ accountName: "ICICI Current", accountCode: "110220", currency: "INR" }) }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.tenantId).toBe("route-t1");

    const glAccount = await Account.findOne({ tenantId: "route-t1", accountName: "ICICI Current" }).lean();
    expect(glAccount).toMatchObject({
      accountName: "ICICI Current",
      name: "ICICI Current",
      accountCode: "110220",
      code: "110220",
      accountClass: "bank",
    });

    const cardRes = await POST(
      makeRequest(URL, { method: "POST", body: JSON.stringify({ accountName: "HDFC Corporate Card", accountType: "credit_card", currency: "INR" }) }),
    );
    expect(cardRes.status).toBe(201);
    const cardGl = await Account.findOne({ tenantId: "route-t1", accountName: "HDFC Corporate Card" }).lean();
    expect(cardGl?.accountClass).toBe("borrowing");
  });

  it("POST creates a tenant-scoped bank account + linked GL account; GET only returns that tenant's accounts", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession("route-t1"));
    await AccountType.create({ tenantId: "route-t1", name: "Bank", segment: "asset", createdBy: new mongoose.Types.ObjectId() });

    const postRes = await POST(
      makeRequest(URL, { method: "POST", body: JSON.stringify({ accountName: "HDFC Current", currency: "INR" }) }),
    );
    expect(postRes.status).toBe(201);
    const postBody = await postRes.json();
    expect(postBody.data.tenantId).toBe("route-t1");

    const glAccount = await Account.findOne({ tenantId: "route-t1", accountName: "HDFC Current" });
    expect(glAccount).not.toBeNull();

    await BankAccount.create({
      tenantId: "route-t2",
      accountType: "bank",
      accountName: "Other Tenant Account",
      currency: "USD",
      glAccountId: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(),
    });

    const getRes = await GET(makeRequest(URL));
    const getBody = await getRes.json();
    expect(getBody.data).toHaveLength(1);
    expect(getBody.data[0].accountName).toBe("HDFC Current");
  });
});
