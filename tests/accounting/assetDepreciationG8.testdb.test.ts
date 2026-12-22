/**
 * QA-02 Golden Test G8 (Bug B4 — live finding):
 * Straight-line depreciation of ₹12,00,000 over 5 years on a confirmed "running" asset
 * posts ₹20,000/month to an Accumulated Depreciation (`accumulated_depreciation`) contra
 * account instead of returning 404 or crediting the gross PPE asset account directly.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Asset from "@/models/finance/Asset";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { seedPackAccountRoles } from "@/lib/accounting/accountRoles";
import { computeAssetRegisterToGl } from "@/lib/accounting/registerToGl";
import { POST as computeAssetPost } from "@/app/api/finance/assets/compute/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-g8-asset-dep";
const ADMIN_ID = new mongoose.Types.ObjectId().toString();

/** COR-14: depreciation needs the asset's cost in the books. */
async function bookCost(accountId: unknown, amount: number) {
  await JournalEntry.create({
    tenantId: T, status: "posted", voucherStatus: "posted", header: { name: "CAP-G8", date: new Date("2026-04-01"), journalType: "general" },
    lineIds: [{ accountId, label: "Cost", debit: amount, credit: 0 }, { accountId: new mongoose.Types.ObjectId(), label: "Cost", debit: 0, credit: amount }],
    totals: { amountUntaxed: amount, amountTax: 0, amountTotal: amount },
  } as any);
}

describe.skipIf(!runDb)("QA-02 G8 (B4): fixed asset depreciation on running assets & contra account (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      Organization.init(),
      Account.init(),
      AccountRole.init(),
      Asset.init(),
      Counter.init(),
      JournalEntry.init(),
    ]);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    (auth as any).mockResolvedValue({
      user: { id: ADMIN_ID, tenantId: T, role: "admin", name: "Asset Admin", email: "asset@g8.test" },
    });
    const q = { tenantId: T };
    await Promise.all([
      Organization.deleteMany({ subdomain: T }),
      Account.deleteMany(q),
      AccountRole.deleteMany(q),
      Asset.deleteMany(q),
      Counter.deleteMany(q),
      JournalEntry.deleteMany(q),
    ]);
    await Organization.create({
      name: "G8 Test Org",
      subdomain: T,
      ownerUserId: ADMIN_ID,
      isActive: true,
      settings: { ledger: { v2: { reports: true, write: true } } },
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
  });

  it("G8 (B4): straight-line depreciation of ₹12,00,000 over 5 years on a running asset posts ₹20,000 to §67 accumulated_depreciation", async () => {
    const prevMode = process.env.POSTING_GUARD_MODE;
    process.env.POSTING_GUARD_MODE = "enforce";
    try {
      await applyStartingChart({ tenantId: T, createdBy: ADMIN_ID, rows: inStartingChart(["ind-as"]) });
      await seedPackAccountRoles(T);

      const ppeAccount = await Account.findOne({ tenantId: T, code: "120110" }).lean<any>();
      const depExpAccount = await Account.findOne({ tenantId: T, accountClass: "depreciation_expense" }).lean<any>();
      const expectedContra = await Account.findOne({ tenantId: T, code: "120111", accountClass: "accumulated_depreciation" }).lean<any>();
      expect(ppeAccount).toBeTruthy();
      expect(depExpAccount).toBeTruthy();
      expect(expectedContra).toBeTruthy();

      await bookCost(ppeAccount._id, 1_200_000);
      const asset = await Asset.create({
        tenantId: T,
        name: "CNC Machining Center",
        purchaseDate: new Date("2026-04-01"),
        originalValue: 1_200_000,
        salvageValue: 0,
        method: "linear",
        durationYears: 5,
        accounts: {
          assetAccountId: ppeAccount._id,
          depreciationAccountId: depExpAccount._id,
        },
        status: "running",
      });

      const res = await computeAssetPost(
        makeRequest("http://localhost/api/finance/assets/compute", {
          method: "POST",
          body: JSON.stringify({ assetId: String(asset._id) }),
        }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.journalEntry).toBeTruthy();

      const je = await JournalEntry.findById(body.journalEntry._id).lean<any>();
      expect(je.origin).toBe("depreciation");
      expect(je.guard?.status).toBe("clear");
      expect(je.guard?.violations ?? []).toEqual([]);

      const drLine = je.lineIds.find((l: any) => l.debit > 0);
      const crLine = je.lineIds.find((l: any) => l.credit > 0);
      expect(drLine.debit).toBe(20_000);
      expect(String(drLine.accountId)).toBe(String(depExpAccount._id));
      expect(crLine.credit).toBe(20_000);
      // Gross block PPE must remain untouched; credit goes to Accumulated Depreciation contra account.
      expect(String(crLine.accountId)).toBe(String(expectedContra._id));
      expect(String(crLine.accountId)).not.toBe(String(ppeAccount._id));
    } finally {
      process.env.POSTING_GUARD_MODE = prevMode;
    }
  });

  it("creates a §67-valid 6-digit accumulated_depreciation contra account when none exists and keeps register-to-GL tie-out inclusive of running assets", async () => {
    const ppe = await Account.create({
      tenantId: T,
      code: "120910",
      accountCode: "120910",
      name: "Custom Tooling",
      accountName: "Custom Tooling",
      accountClass: "ppe",
      isPosting: true,
      isActive: true,
      status: "active",
    });
    const depExp = await Account.create({
      tenantId: T,
      code: "810110",
      accountCode: "810110",
      name: "Depreciation",
      accountName: "Depreciation",
      accountClass: "depreciation_expense",
      isPosting: true,
      isActive: true,
      status: "active",
    });

    await bookCost(ppe._id, 600_000);
    const asset = await Asset.create({
      tenantId: T,
      name: "Custom Jig",
      purchaseDate: new Date("2026-04-01"),
      originalValue: 600_000,
      salvageValue: 0,
      method: "linear",
      durationYears: 5,
      accounts: {
        assetAccountId: ppe._id,
        depreciationAccountId: depExp._id,
      },
      status: "running",
    });

    const res = await computeAssetPost(
      makeRequest("http://localhost/api/finance/assets/compute", {
        method: "POST",
        body: JSON.stringify({ assetId: String(asset._id) }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const crLine = body.journalEntry.lineIds.find((l: any) => l.credit > 0);
    expect(crLine.credit).toBe(10_000);
    expect(String(crLine.accountId)).not.toBe(String(ppe._id));

    const createdContra = await Account.findById(crLine.accountId).lean<any>();
    expect(createdContra).toBeTruthy();
    expect(createdContra.accountClass).toBe("accumulated_depreciation");
    expect(createdContra.code).toMatch(/^12\d{4}$/);
    expect(createdContra.accountCode).toBe(createdContra.code);
    expect(String(createdContra.parentId)).toBe(String(ppe._id));

    const tieOut = await computeAssetRegisterToGl(T, String(ppe._id));
    expect(tieOut.registerCost).toBe(600_000);
  });
});

