/** §62 mapping_versions (D17(3)): overrides only, statement effect, materiality 0, second-user approval. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import MappingVersion from "@/models/finance/MappingVersion";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { decideMappingVersion, overridesInForce, proposeMappingChange } from "@/lib/accounting/statements/mappingVersions";
import { POST as proposePOST, GET as listGET } from "@/app/api/v1/mappings/[layoutId]/versions/route";
import { POST as decidePOST } from "@/app/api/v1/mappings/[layoutId]/versions/[version]/[decision]/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-s3-mapping";
const A = new mongoose.Types.ObjectId().toString();
const B = new mongoose.Types.ObjectId().toString();
const L = "IN-S3-DIV2";

const as = (userId: string, role = "finance") => vi.mocked(auth).mockResolvedValue({ user: { id: userId, tenantId: T, role } } as never);
const json = (body: unknown) => new Request("http://t/x", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) as never;

async function clean() {
  const q = { tenantId: T };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountingSettings.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q),
    JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), MappingVersion.deleteMany(q), Organization.deleteMany({ subdomain: T }),
  ]);
}

describe.skipIf(!run)("mapping_versions", () => {
  let borrowing: string;
  let idle: string;
  let revenue: string;

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await MappingVersion.init();
    await clean();
    await Organization.create({ name: T, subdomain: T, ownerUserId: A, settings: { ledger: { v2: { reports: true } } } });
    await applyStartingChart({ tenantId: T, createdBy: A, rows: inStartingChart(["trading"]) });
    const byClass = async (c: string) => String((await Account.findOne({ tenantId: T, accountClass: c }).lean<any>())._id);
    borrowing = await byClass("borrowing");
    idle = await byClass("deposit");
    revenue = await byClass("revenue");
    const bank = await byClass("bank");
    const post = (dr: string, cr: string, amount: number) => createPostedJournalEntry({
      tenantId: T, origin: "manual", voucherType: "journal", createdBy: A,
      header: { journalType: "general", date: new Date() },
      lineIds: [{ accountId: dr, debit: amount, credit: 0 }, { accountId: cr, debit: 0, credit: amount }],
    } as any, null, { emitEvent: false });
    await post(bank, borrowing, 25_000);
    await post(bank, revenue, 1_000);
  }, 120_000);

  afterAll(clean);

  it("a balance-moving change waits for a different user and shows its statement effect", async () => {
    const { version, needsApproval } = await proposeMappingChange({ tenantId: T, layoutId: L, changes: [{ accountId: borrowing, lineId: "BS.L2.a" }], reason: "Repayable within 12 months", userId: A });
    expect(needsApproval).toBe(true);
    expect(version).toMatchObject({ version: 1, status: "pending", movedMinor: 2_500_000, materialityMinor: 0, changes: [{ accountId: borrowing, fromLineId: "BS.L1.a", toLineId: "BS.L2.a" }] });
    const effect = Object.fromEntries(version.statementEffect.map((e: any) => [e.lineId, [e.beforeMinor, e.afterMinor]]));
    expect(effect["BS.L1.a"]).toEqual([2_500_000, 0]);
    expect(effect["BS.L2.a"]).toEqual([0, 2_500_000]);
    expect(effect["BS.EL.T"]).toBeUndefined(); // totals do not move

    expect((await overridesInForce(T, L, "2099-01-01")).version).toBe(0); // pending is not in force
    await expect(proposeMappingChange({ tenantId: T, layoutId: L, changes: [{ accountId: idle, lineId: "BS.A1.h3" }], reason: "x", userId: A })).rejects.toMatchObject({ code: "PENDING_VERSION" });
    await expect(decideMappingVersion({ tenantId: T, layoutId: L, version: 1, userId: A, decision: "approved" })).rejects.toMatchObject({ code: "SAME_USER" });
    expect(await decideMappingVersion({ tenantId: T, layoutId: L, version: 1, userId: B, decision: "approved" })).toMatchObject({ status: "approved", decidedBy: B });
    await expect(decideMappingVersion({ tenantId: T, layoutId: L, version: 1, userId: B, decision: "rejected" })).rejects.toMatchObject({ code: "NOT_PENDING" });

    const inForce = await overridesInForce(T, L, version.effectiveFrom);
    expect(inForce.version).toBe(1);
    expect([...inForce.overrides]).toEqual([[borrowing, "BS.L2.a"]]);
    expect((await overridesInForce(T, L, "2000-01-01")).version).toBe(0);
  });

  it("a change that moves no balance applies at once; versions keep the full override set", async () => {
    const { version, needsApproval } = await proposeMappingChange({ tenantId: T, layoutId: L, changes: [{ accountId: idle, lineId: "BS.A1.h3" }], reason: "Security deposits are loans", userId: A });
    expect(needsApproval).toBe(false);
    expect(version).toMatchObject({ version: 2, status: "approved", movedMinor: 0 });
    expect(version.overrides.map((o: any) => o.lineId).sort()).toEqual(["BS.A1.h3", "BS.L2.a"]);
    // Moving back to the registry line removes the override.
    const back = await proposeMappingChange({ tenantId: T, layoutId: L, changes: [{ accountId: idle, lineId: null }], reason: "Undo", userId: A });
    expect(back.version.overrides).toEqual([{ accountId: borrowing, lineId: "BS.L2.a" }]);
  });

  it("refuses bad lines, cross-statement moves, missing reasons and no-op changes", async () => {
    const base = { tenantId: T, layoutId: L, userId: A, reason: "r" };
    await expect(proposeMappingChange({ ...base, changes: [{ accountId: borrowing, lineId: "BS.L1.T" }] })).rejects.toMatchObject({ code: "INVALID_LINE", status: 422 });
    await expect(proposeMappingChange({ ...base, changes: [{ accountId: revenue, lineId: "BS.A2.d" }] })).rejects.toMatchObject({ code: "INVALID_LINE" });
    await expect(proposeMappingChange({ ...base, changes: [{ accountId: borrowing, lineId: "BS.X" }] })).rejects.toMatchObject({ code: "INVALID_LINE" });
    await expect(proposeMappingChange({ ...base, reason: " ", changes: [{ accountId: borrowing, lineId: "BS.L1.a" }] })).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    await expect(proposeMappingChange({ ...base, changes: [{ accountId: borrowing, lineId: "BS.L2.a" }] })).rejects.toMatchObject({ code: "NO_CHANGES" });
    await expect(proposeMappingChange({ ...base, layoutId: "US-GAAP", changes: [] })).rejects.toMatchObject({ code: "UNKNOWN_LAYOUT", status: 404 });
  });

  it("routes: role gate, propose, list, approve by a second user", async () => {
    const ctx = { params: Promise.resolve({ layoutId: L }) };
    as(A, "sales");
    expect((await proposePOST(json({}), ctx)).status).toBe(403);
    as(A);
    const res = await proposePOST(json({ changes: [{ accountId: revenue, lineId: "PL.II" }], reason: "Interest is other income" }), ctx);
    expect(res.status).toBe(201);
    const v = (await res.json()).data.version.version;
    expect((await decidePOST(json({}), { params: Promise.resolve({ layoutId: L, version: String(v), decision: "approve" }) })).status).toBe(409);
    as(B, "admin");
    expect((await decidePOST(json({}), { params: Promise.resolve({ layoutId: L, version: String(v), decision: "approve" }) })).status).toBe(200);
    const list = (await (await listGET(json({}), ctx)).json()).data;
    expect(list[0]).toMatchObject({ version: v, status: "approved" });
  });
});
