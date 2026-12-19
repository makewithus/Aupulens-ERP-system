import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const run = process.env.QA_RUN_DB_TESTS === "1";

const mockUser = vi.hoisted(() => ({ id: "", tenantId: "", role: "admin" }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: mockUser })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import MigrationHistoryEntry from "@/models/admin/MigrationHistoryEntry";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { applyOpeningPlan, buildOpeningPlan, openingBlockers } from "@/lib/migration/v2/opening";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { PATCH as patchSalesInv, DELETE as delSalesInv } from "@/app/api/sales/invoices/[id]/route";
import { PATCH as patchBill, DELETE as delBill } from "@/app/api/finance/bills/[id]/route";

describe.skipIf(!run)("Migration v2 read-only history layer (#8)", () => {
  const T = `t-mighist-${Date.now()}`;
  const U = String(new mongoose.Types.ObjectId());

  beforeAll(async () => {
    await connectDB();
    mockUser.id = U;
    mockUser.tenantId = T;
    await applyStartingChart({ tenantId: T, createdBy: U, rows: inStartingChart([]) });
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("loads history journal_line and open_item read-only without changing opening balances, and feeds prior-year statements & comparison columns", async () => {
    const rev = await Account.findOne({ tenantId: T, accountClass: "revenue" }).select("code").lean<any>();
    const cash = await Account.findOne({ tenantId: T, accountClass: "cash" }).select("code").lean<any>();
    const bank = await Account.findOne({ tenantId: T, accountClass: "bank" }).select("code").lean<any>();
    const re = await Account.findOne({ tenantId: T, accountClass: "retained_earnings" }).select("code").lean<any>();
    expect(rev && cash && bank && re).toBeTruthy();

    const project = await MigrationProject.create({
      tenantId: T,
      name: "Hist Test Co",
      sourceSystem: "excel_csv",
      strategy: "opening_balance",
      cutoverDate: new Date("2026-04-01T00:00:00Z"),
      owner: U,
    });
    const fileId = new mongoose.Types.ObjectId();
    const base = { tenantId: T, projectId: project._id, issues: [] };
    await MigrationStaging.insertMany([
      { ...base, entityType: "account", sourceKey: `a:${bank.code}`, lineage: { fileId, row: 1 }, fields: { code: bank.code, name: "Bank", class: "bank", openingMinor: 600_000_00 } },
      { ...base, entityType: "account", sourceKey: `a:${re.code}`, lineage: { fileId, row: 2 }, fields: { code: re.code, name: "Retained Earnings", class: "retained_earnings", openingMinor: -600_000_00 } },
      { ...base, entityType: "party", sourceKey: "p:C1", lineage: { fileId, row: 3 }, fields: { kind: "customer", code: "C1", name: "Alpha Optics", openingMinor: 0 } },
      { ...base, entityType: "party", sourceKey: "p:V1", lineage: { fileId, row: 4 }, fields: { kind: "vendor", code: "V1", name: "Beta Glass", openingMinor: 0 } },
      { ...base, entityType: "open_item", sourceKey: "o:HIST-INV-1", lineage: { fileId, row: 5 }, fields: { kind: "invoice", party: "C1", number: "HIST-INV-1", date: "2025-10-10", totalMinor: 1_000_000_00, residualMinor: 0, taxMinor: 0, history: true } },
      { ...base, entityType: "open_item", sourceKey: "o:HIST-BILL-1", lineage: { fileId, row: 6 }, fields: { kind: "bill", party: "V1", number: "HIST-BILL-1", date: "2025-10-12", totalMinor: 400_000_00, residualMinor: 0, taxMinor: 0, history: true } },
      { ...base, entityType: "journal_line", sourceKey: "j:1", lineage: { fileId, row: 7 }, fields: { voucherNo: "JV-H1", date: "2025-10-10", account: bank.code, debitMinor: 1_000_000_00, creditMinor: 0, narration: "FY25-26 Sales cash", history: true } },
      { ...base, entityType: "journal_line", sourceKey: "j:2", lineage: { fileId, row: 8 }, fields: { voucherNo: "JV-H1", date: "2025-10-10", account: rev.code, debitMinor: 0, creditMinor: 1_000_000_00, narration: "FY25-26 Sales", history: true } },
    ]);

    const plan = await buildOpeningPlan(T, String(project._id));
    expect(plan.historyOpenItems).toHaveLength(2);
    expect(plan.historyJournalLines).toHaveLength(2);
    expect(plan.skipped.journal_line).toBeUndefined();
    expect(plan.skipped.open_item).toBeUndefined();

    const applied = await applyOpeningPlan(plan, U);
    expect(applied.created.history_entry).toBe(2);
    expect(applied.created.history_invoice).toBe(1);
    expect(applied.created.history_bill).toBe(1);

    // 1. Live opening balances untouched (zero double-counting!) and zero blockers
    const chk = await openingBlockers(T, plan.suspenseCode);
    expect(chk.blockers).toEqual([]);
    const bankBal = chk.balances.accounts.find((a) => a.code === bank.code);
    expect(bankBal?.closingMinor).toBe(600_000_00); // NOT 16,00,000!

    // 2. Prior-year P&L and comparison column show imported FY25-26 revenue (₹10L)
    const prevPl = await buildStatement({ tenantId: T, type: "pl", from: "2025-04-01", to: "2026-03-31" });
    const prevRevRow = prevPl.rows.find((r) => r.accountId === String(rev._id));
    expect(prevRevRow?.cells[0]?.amountMinor).toBe(1_000_000_00);

    const cmpPl = await buildStatement({ tenantId: T, type: "pl", from: "2026-04-01", to: "2027-03-31", compare: "prior_year" });
    const cmpRevRow = cmpPl.rows.find((r) => r.accountId === String(rev._id));
    expect(cmpRevRow?.cells[1]?.amountMinor).toBe(1_000_000_00);

    // 3. History entries & docs are immutable / read-only
    await expect(MigrationHistoryEntry.updateOne({ tenantId: T }, { $set: { narration: "tamper" } })).rejects.toThrow(/read-only/i);
    const hInv = await SalesInvoice.findOne({ tenantId: T, number: "HIST-INV-1" }).lean<any>();
    const hBill = await Invoice.findOne({ tenantId: T, name: "HIST-BILL-1" }).lean<any>();
    expect(hInv?.isHistoryOnly).toBe(true);
    expect(hBill?.isHistoryOnly).toBe(true);

    expect((await patchSalesInv(new NextRequest("http://localhost", { method: "PATCH", body: JSON.stringify({ notes: "x" }) }), { params: Promise.resolve({ id: String(hInv._id) }) })).status).toBe(409);
    expect((await delSalesInv(new NextRequest("http://localhost", { method: "DELETE" }), { params: Promise.resolve({ id: String(hInv._id) }) })).status).toBe(409);
    expect((await patchBill(new NextRequest("http://localhost", { method: "PATCH", body: JSON.stringify({ reference: "x" }) }), { params: Promise.resolve({ id: String(hBill._id) }) })).status).toBe(409);
    expect((await delBill(new NextRequest("http://localhost", { method: "DELETE" }), { params: Promise.resolve({ id: String(hBill._id) }) })).status).toBe(409);

    // 4. Extended invariants ignore read-only history docs
    const ext = await checkExtendedInvariants(T);
    expect(ext.inv4.ok).toBe(true);
    expect(ext.inv7.ok).toBe(true);
  }, 60_000);
});

