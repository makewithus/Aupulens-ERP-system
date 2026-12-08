import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

process.env.MONGODB_URI = "mongodb://localhost:27017/aupulens_test_route_account_types";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import AccountType from "@/models/finance/AccountType";
import { makeRequest, mockSession } from "./_helpers/routeTestUtils";

const URL = "http://localhost/api/finance/accounting/account-types";

let GET: typeof import("@/app/api/finance/accounting/account-types/route").GET;
let POST: typeof import("@/app/api/finance/accounting/account-types/route").POST;

describe("account-types CRUD route", () => {
  beforeAll(async () => {
    await mongoose.connect(process.env.MONGODB_URI!);
    await AccountType.init();
    ({ GET, POST } = await import("@/app/api/finance/accounting/account-types/route"));
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });

  afterEach(async () => {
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
    const res = await POST(makeRequest(URL, { method: "POST", body: JSON.stringify({ name: "X", segment: "asset" }) }));
    expect(res.status).toBe(401);
  });

  it("GET is read-only (F10: no auto-seeding) and only returns the caller tenant's legacy types", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession("route-t1"));
    await AccountType.create({ tenantId: "route-t1", name: "Legacy Asset Type", segment: "asset", createdBy: new mongoose.Types.ObjectId() });
    await AccountType.create({ tenantId: "route-t2", name: "Other Tenant Type", segment: "liability", createdBy: new mongoose.Types.ObjectId() });

    const getRes = await GET(makeRequest(URL));
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    const names = getBody.accountTypes.map((a: any) => a.name);
    expect(names).toEqual(["Legacy Asset Type"]);

    // Empty tenant stays empty on GET (no seedNewChartOfAccounts).
    vi.mocked(auth).mockResolvedValue(mockSession("route-empty"));
    const emptyRes = await GET(makeRequest(URL));
    expect(emptyRes.status).toBe(200);
    expect((await emptyRes.json()).accountTypes).toEqual([]);
  });

  it("POST returns 410 USER_TYPES_RETIRED (ACC-02)", async () => {
    vi.mocked(auth).mockResolvedValue(mockSession("route-t3"));
    const res = await POST(makeRequest(URL, { method: "POST", body: JSON.stringify({ name: "Custom", segment: "asset" }) }));
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe("USER_TYPES_RETIRED");
  });
});
