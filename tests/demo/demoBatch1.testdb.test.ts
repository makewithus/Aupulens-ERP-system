import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import BankStatement from "@/models/finance/BankStatement";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import { loadKaveriDataset } from "@/lib/demo/loadKaveriDataset";
import { DEMO_TENANT_ID, DEMO_USER_EMAIL } from "@/lib/demo/config";

const RUN_DB = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!RUN_DB)("Kaveri dataset demo loader (integration)", () => {
  beforeAll(async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI must be set when QA_RUN_DB_TESTS=1");
    await mongoose.connect(uri);
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it(
    "loads all Kaveri collections, shifts dates to yesterday, reconciles Trial Balance to expected_trial_balance.json, and supports clean --drop reload",
    async () => {
      const yesterday = new Date(Date.UTC(2026, 11, 11));
      const firstRun = await loadKaveriDataset({
        tenantId: DEMO_TENANT_ID,
        drop: true,
        verify: true,
        asOfYesterday: yesterday,
      });

      expect(firstRun.shiftDays).toBe(11);
      expect(firstRun.trialBalanceMismatches).toEqual([]);
      expect(firstRun.trialBalanceAccountsChecked).toBe(53);
      expect(firstRun.counts.accounts).toBe(53);
      expect(firstRun.counts.journals).toBe(4317);
      expect(firstRun.counts.attendance).toBe(23965);
      expect(firstRun.counts.salesInvoices).toBe(422);
      expect(firstRun.counts.vendorBills).toBe(843);
      expect(firstRun.counts.pendingActions).toBe(5);

      const demoUser = await User.findOne({
        tenantId: DEMO_TENANT_ID,
        email: DEMO_USER_EMAIL,
      }).lean();
      expect(demoUser?.role).toBe("admin");
      expect(demoUser?.status).toBe("active");

      const org = await Organization.findOne({ subdomain: DEMO_TENANT_ID }).lean();
      expect(org?.name).toBe("Kaveri Precision Industries Pvt Ltd");
      expect(org?.isActive).toBe(true);

      const openInvCount = await SalesInvoice.countDocuments({
        tenantId: DEMO_TENANT_ID,
        status: { $in: ["saved", "partially_paid", "overdue"] },
      });
      expect(openInvCount).toBe(34);

      const stmt = await BankStatement.findOne({ tenantId: DEMO_TENANT_ID }).lean();
      const unreconciledCount = (stmt?.lineIds || []).filter((l: any) => !l.isReconciled).length;
      expect(unreconciledCount).toBe(41);

      const heldItem = await AiAttentionItem.findOne({
        tenantId: DEMO_TENANT_ID,
        workflowId: "payment_approval",
      }).lean();
      expect(heldItem?.impactAmount).toBe(480000);
      expect(heldItem?.status).toBe("open");

      // Idempotent reload with drop: true leaves exact counts with no duplicates
      const secondRun = await loadKaveriDataset({
        tenantId: DEMO_TENANT_ID,
        drop: true,
        verify: true,
        asOfYesterday: yesterday,
      });
      expect(secondRun.counts.accounts).toBe(53);
      expect(await Account.countDocuments({ tenantId: DEMO_TENANT_ID })).toBe(53);
    },
    180_000,
  );
});

