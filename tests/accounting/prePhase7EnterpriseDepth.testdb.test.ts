import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { auth } from "@/auth";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createJournalEntry, createPostedJournalEntry, PostingRuleError, updateJournalEntry } from "@/lib/accounting/posting";
import { buildStatement } from "@/lib/accounting/statements/engine";
import {
  applyNaturalLayoutEdit,
  buildAdaptiveManagementLayout,
  undoLayoutVersion,
} from "@/lib/accounting/statements/layoutBuilder";
import {
  approvePaymentRun,
  createPaymentRun,
  settlePaymentRunFeedback,
} from "@/lib/accounting/paymentRuns";
import {
  createAllocationSchedule,
  executeDriverAllocation,
  splitPoolByWeights,
} from "@/lib/accounting/allocations";
import {
  assessTaxCase,
  createTaxCase,
  postTaxDemandPayment,
  resolveTaxCaseOutcome,
} from "@/lib/accounting/taxCases";
import { DOCUMENT_STATUS, VOUCHER_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { POST as reversePost } from "@/app/api/finance/journal-entries/[id]/reverse/route";
import { closeFiscalYear } from "@/lib/accounting/yearEndClose";
import { setRoleAccount } from "@/lib/accounting/accountRoles";

const runDb = process.env.QA_RUN_DB_TESTS === "1";

describe("§62.1.9 & §67.17–18 pure logic checks", () => {
  it("FIN-E07: splitPoolByWeights distributes indivisible paise with zero rounding loss and rejects non-positive weights", () => {
    const shares = splitPoolByWeights(100, [{ weight: 1 }, { weight: 1 }, { weight: 1 }]);
    expect(shares).toEqual([34, 33, 33]);
    expect(shares.reduce((s, v) => s + v, 0)).toBe(100);
    expect(() => splitPoolByWeights(100, [{ weight: -1 }, { weight: 2 }])).toThrowError(/positive finite/);
  });
});

describe.skipIf(!runDb)("Pre-Stage-7 Enterprise Finance Depth & Bug Fixes F18/F20/F21 (27183)", () => {
  const newOid = () => new mongoose.Types.ObjectId();

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString("hex");
    await connectDB();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("F18, F20, F21, §62.1.9, FIN-E01 (GT-FIN-E01), FIN-E07 (GT-FIN-E07), and §67.18.1 (GT-TAX-01 + I-24)", async () => {
    const T = `t-fin-depth-${newOid().toString()}`;
    const creatorId = String(newOid());
    const approverId = String(newOid());

    await Organization.create({
      name: "Depth Co Pvt Ltd",
      subdomain: T,
      ownerUserId: creatorId,
      settings: {
        country: "IN",
        timezone: "Asia/Kolkata",
        ledger: { v2: { reports: true }, guardMode: "enforce" },
      },
    });
    await applyStartingChart({
      tenantId: T,
      createdBy: creatorId,
      rows: inStartingChart(["services"]),
    });

    const bank = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>();
    const rev = await Account.findOne({ tenantId: T, accountClass: "revenue" }).lean<any>();
    const cap = await Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean<any>();
    const expRent = await Account.findOne({ tenantId: T, accountClass: "other_expense", name: /^Rent$/i }).lean<any>();
    const expPower = await Account.findOne({ tenantId: T, accountClass: "other_expense", name: /Power/i }).lean<any>();
    const reAcct = await Account.findOne({ tenantId: T, accountClass: "retained_earnings" }).lean<any>();
    const ap = await Account.findOne({ tenantId: T, accountClass: "trade_payable" }).lean<any>();
    const depositAcct = await Account.create({
      tenantId: T,
      code: "123990",
      accountCode: "123990",
      name: "Taxes paid under protest",
      accountName: "Taxes paid under protest",
      accountClass: "deposit",
      createdBy: creatorId,
    });
    const provisionAcct = await Account.create({
      tenantId: T,
      code: "215990",
      accountCode: "215990",
      name: "GST Demand Provision",
      accountName: "GST Demand Provision",
      accountClass: "provision",
      createdBy: creatorId,
    });
    const refundAcct = await Account.create({
      tenantId: T,
      code: "113990",
      accountCode: "113990",
      name: "GST Refund Receivable",
      accountName: "GST Refund Receivable",
      accountClass: "tax_input",
      createdBy: creatorId,
    });

    await setRoleAccount(T, "retained_earnings", String(reAcct._id), { userId: creatorId });
    await setRoleAccount(T, "ap_control", String(ap._id), { userId: creatorId });

    // Fund bank with opening capital ₹50L + post FY2025-26 revenue ₹20L
    await createPostedJournalEntry({
      tenantId: T,
      origin: "opening_balance",
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { journalType: "opening", date: new Date("2025-04-01T06:30:00Z"), ref: "OPEN-CAP" },
      lineIds: [
        { accountId: bank._id, debit: 5_000_000, credit: 0, label: "Capital in" },
        { accountId: cap._id, debit: 0, credit: 5_000_000, label: "Share cap" },
      ],
      createdBy: creatorId,
    });
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { journalType: "general", date: new Date("2025-08-15T06:30:00Z"), ref: "REV-MAJOR" },
      lineIds: [
        { accountId: bank._id, debit: 2_000_000, credit: 0, label: "Service receipts" },
        { accountId: rev._id, debit: 0, credit: 2_000_000, label: "Advisory fees" },
      ],
      createdBy: creatorId,
    });
    await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { journalType: "general", date: new Date("2025-09-10T06:30:00Z"), ref: "PWR-SMALL" },
      lineIds: [
        { accountId: expPower._id, debit: 1000, credit: 0, label: "Tiny power bill (<1%)" },
        { accountId: bank._id, debit: 0, credit: 1000, label: "Paid tiny power" },
      ],
      createdBy: creatorId,
    });

    // F18 + FIN-E08: Required dimension alias ("department" -> "departmentId") blocks posting without departmentId
    await Account.updateOne({ _id: expRent._id, tenantId: T }, { $set: { dimensionPolicy: { required: ["department"] } } });
    await expect(
      createPostedJournalEntry({
        tenantId: T,
        origin: "manual",
        voucherType: VOUCHER_TYPE.JOURNAL,
        header: { journalType: "general", date: new Date("2025-10-01T06:30:00Z"), ref: "NO-DIM" },
        lineIds: [
          { accountId: expRent._id, debit: 50_000, credit: 0, label: "Missing dept" },
          { accountId: bank._id, debit: 0, credit: 50_000, label: "Bank out" },
        ],
        createdBy: creatorId,
      }),
    ).rejects.toBeInstanceOf(PostingRuleError);

    // FIN-E07 / GT-FIN-E07: Shared rent ₹3,00,000 allocated 60:40 across Plant & Office -> feeds department breakdown; duplicate period blocked
    const allocSched = await createAllocationSchedule(T, {
      name: "Monthly Facility Rent",
      targetAccountId: String(expRent._id),
      offsetAccountId: String(bank._id),
      driverType: "area",
      targets: [
        { label: "Plant", weight: 60, dimensions: { departmentId: "PLANT" } },
        { label: "Office", weight: 40, dimensions: { departmentId: "OFFICE" } },
      ],
      createdBy: creatorId,
    });
    const allocOut = await executeDriverAllocation(T, String(allocSched._id), {
      poolMinor: 30_000_000,
      date: new Date("2025-10-15T06:30:00Z"),
      userId: creatorId,
    });
    expect(allocOut.sharesMinor.map((s) => s.amountMinor)).toEqual([18_000_000, 12_000_000]);
    await expect(
      executeDriverAllocation(T, String(allocSched._id), {
        poolMinor: 30_000_000,
        date: new Date("2025-10-20T06:30:00Z"),
        userId: creatorId,
      }),
    ).rejects.toMatchObject({ code: "ALLOCATION_ALREADY_RUN", status: 409 });

    const deptPl = await buildStatement({
      tenantId: T,
      type: "pl",
      from: "2025-10-01",
      to: "2025-10-31",
      breakdown: ["department"],
      view: "statutory",
    });
    expect(deptPl.columns.some((c) => c.dims?.departmentId === "PLANT")).toBe(true);
    expect(deptPl.columns.some((c) => c.dims?.departmentId === "OFFICE")).toBe(true);

    // Clear dimensionPolicy before remaining steps
    await Account.updateOne({ _id: expRent._id, tenantId: T }, { $unset: { dimensionPolicy: "" } });

    // F21: Editing lines after another user approved invalidates prior approval
    const draftJe = await createJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: VOUCHER_TYPE.JOURNAL,
      status: DOCUMENT_STATUS.DRAFT,
      voucherStatus: VOUCHER_STATUS.DRAFT,
      header: { journalType: "general", date: new Date("2025-11-05T06:30:00Z"), ref: "F21-TEST" },
      lineIds: [
        { accountId: expPower._id, debit: 5000, credit: 0, label: "Original expense" },
        { accountId: bank._id, debit: 0, credit: 5000, label: "Original bank" },
      ],
      createdBy: creatorId,
    });
    await JournalEntry.updateOne(
      { _id: draftJe._id, tenantId: T },
      { $set: { voucherStatus: VOUCHER_STATUS.APPROVED, approvalDetails: { approvedBy: approverId, approvedAt: new Date() } } },
    );
    const editedAfterApprove = await updateJournalEntry(T, draftJe._id, {
      lineIds: [
        { accountId: expPower._id, debit: 99999, credit: 0, label: "Tampered expense" },
        { accountId: bank._id, debit: 0, credit: 99999, label: "Tampered bank" },
      ],
    });
    expect(editedAfterApprove?.approvalDetails?.approvedAt).toBeUndefined();
    expect(editedAfterApprove?.voucherStatus).toBe(VOUCHER_STATUS.DRAFT);
    await JournalEntry.updateOne({ _id: draftJe._id, tenantId: T }, { $set: { status: DOCUMENT_STATUS.CANCELLED } });

    // §62.1.9: Adaptive management layout ties exact profit, collapses <1% power into "Other", adds EBITDA margin & undoes cleanly
    const layout1 = await buildAdaptiveManagementLayout(T, {
      from: "2025-04-01",
      to: "2026-03-31",
      userId: creatorId,
      archetype: "services",
    });
    expect(layout1.mgmtProfitMinor).toBe(layout1.statProfitMinor);
    expect(layout1.lines.some((l) => l.label.startsWith("Other "))).toBe(true);

    const layoutEdited = await applyNaturalLayoutEdit(T, "Add EBITDA margin", creatorId);
    expect(layoutEdited.lines.some((l) => l.label === "EBITDA margin (%)" && l.locked)).toBe(true);
    await applyNaturalLayoutEdit(T, "Rename Rent to Facility Rent Expense", creatorId);
    const layoutRefreshed = await buildAdaptiveManagementLayout(T, {
      from: "2025-04-01",
      to: "2026-03-31",
      userId: creatorId,
    });
    expect(layoutRefreshed.lines.some((l) => l.label === "EBITDA margin (%)" && l.locked)).toBe(true);
    expect(layoutRefreshed.lines.some((l) => l.label === "Facility Rent Expense" && l.locked)).toBe(true);
    expect(layoutRefreshed.mgmtProfitMinor).toBe(layoutRefreshed.statProfitMinor);

    // §62.1.8: live Management P&L rendering applies custom layout rename and formula rows
    const liveMgmtPl = await buildStatement({ tenantId: T, type: "pl", from: "2025-04-01", to: "2026-03-31", view: "management" });
    expect(liveMgmtPl.rows.some((r) => r.id === "mgmt.formula.ebitda_margin" && r.cells[0].amount !== null)).toBe(true);
    expect(liveMgmtPl.rows.some((r) => r.label === "Facility Rent Expense")).toBe(true);

    const layoutUndone = await undoLayoutVersion(T, creatorId);
    expect(layoutUndone.lines.some((l) => l.id.startsWith("mgmt."))).toBe(true);

    // FIN-E01 / GT-FIN-E01: MSME-first sorting, I-13 IFSC validation, SoD, bank CSV & partial rejection
    const msmeVendor = await Customer.create({
      tenantId: T,
      header: { name: "Micro Precision MSME" },
      contact_details: { email: "msme@vendor.in", phone: "9888877771" },
      createdBy: creatorId,
    });
    const regularVendor = await Customer.create({
      tenantId: T,
      header: { name: "Macro Logistics Ltd" },
      contact_details: { email: "macro@vendor.in", phone: "9888877772" },
      createdBy: creatorId,
    });
    const [billReg, billMsme] = await Invoice.create([
      {
        tenantId: T,
        name: "BILL-REG-1",
        moveType: "in_invoice",
        partnerId: regularVendor._id,
        invoiceDate: new Date("2025-11-01"),
        dueDate: new Date("2025-11-10"), // earlier due date, NOT MSME
        amountTotal: 100_000,
        amountResidual: 100_000,
        state: DOCUMENT_STATUS.POSTED,
        paymentState: "not_paid",
        createdBy: creatorId,
      },
      {
        tenantId: T,
        name: "BILL-MSME-2",
        moveType: "in_invoice",
        partnerId: msmeVendor._id,
        invoiceDate: new Date("2025-11-05"),
        dueDate: new Date("2025-11-25"),
        amountTotal: 50_000,
        amountResidual: 50_000,
        state: DOCUMENT_STATUS.POSTED,
        paymentState: "not_paid",
        createdBy: creatorId,
      },
    ]);

    // Rejects customer invoice (out_invoice) in vendor payment run
    const fakeCustomerInv = await Invoice.create({
      tenantId: T,
      name: "CUST-INV-9",
      moveType: "out_invoice",
      partnerId: regularVendor._id,
      invoiceDate: new Date("2025-11-01"),
      dueDate: new Date("2025-11-10"),
      amountTotal: 10_000,
      amountResidual: 10_000,
      state: DOCUMENT_STATUS.POSTED,
      paymentState: "not_paid",
      createdBy: creatorId,
    });
    await expect(
      createPaymentRun(T, {
        billIds: [String(fakeCustomerInv._id)],
        bankAccountId: String(bank._id),
        createdBy: creatorId,
      }),
    ).rejects.toMatchObject({ code: "BILL_NOT_FOUND" });

    // Missing/bad IFSC rejected by I-13
    await expect(
      createPaymentRun(T, {
        billIds: [String(billReg._id)],
        bankAccountId: String(bank._id),
        createdBy: creatorId,
        bankDetailsByParty: [{ partyId: String(regularVendor._id), accountNumber: "12345678", ifsc: "BAD" }],
      }),
    ).rejects.toMatchObject({ code: "BANK_DETAILS_UNVERIFIED" });

    const payRun = await createPaymentRun(T, {
      billIds: [String(billReg._id), String(billMsme._id)],
      bankAccountId: String(bank._id),
      createdBy: creatorId,
      bankDetailsByParty: [
        { partyId: String(regularVendor._id), isMsme: false, accountNumber: "9988776655", ifsc: "HDFC0001234" },
        { partyId: String(msmeVendor._id), isMsme: true, accountNumber: "1122334455", ifsc: "ICIC0004321" },
      ],
    });
    expect(payRun.items[0].isMsme).toBe(true);
    expect(payRun.items[0].billNumber).toBe("BILL-MSME-2");
    expect(payRun.items[0].bankDetailsOverridden).toBe(true);
    // Duplicate bill in second open run rejected
    await expect(
      createPaymentRun(T, {
        billIds: [String(billMsme._id)],
        bankAccountId: String(bank._id),
        createdBy: creatorId,
      }),
    ).rejects.toMatchObject({ code: "BILL_ALREADY_IN_RUN", status: 409 });

    await expect(approvePaymentRun(T, String(payRun._id), creatorId)).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    await expect(approvePaymentRun(T, String(payRun._id), approverId)).rejects.toMatchObject({ code: "BANK_DETAILS_APPROVAL_REQUIRED" });
    const exportedRun = await approvePaymentRun(T, String(payRun._id), approverId, { confirmBankOverrides: true });
    expect(exportedRun.bankFileCsv).toContain("BILL-MSME-2,Micro Precision MSME,YES,ICIC0004321,1122334455,50000.00");

    // Partial feedback leaves run exported (not prematurely settled) until remaining item receives feedback
    const partialRun = await settlePaymentRunFeedback(
      T,
      String(payRun._id),
      [{ billId: String(billMsme._id), status: "confirmed" }],
      approverId,
      new Date("2025-11-26T06:30:00Z"),
    );
    expect(partialRun.status).toBe("exported");

    const settledRun = await settlePaymentRunFeedback(
      T,
      String(payRun._id),
      [{ billId: String(billReg._id), status: "rejected", reason: "Wrong IFSC" }],
      approverId,
      new Date("2025-11-26T06:30:00Z"),
    );
    expect(settledRun.status).toBe("settled");
    expect(settledRun.items.find((i) => i.billNumber === "BILL-MSME-2")?.status).toBe("confirmed");
    expect(settledRun.items.find((i) => i.billNumber === "BILL-REG-1")?.status).toBe("rejected");
    const unpaidReg = await Invoice.findById(billReg._id).lean<any>();
    expect(unpaidReg.amountResidual).toBe(100_000);
    const paidMsme = await Invoice.findById(billMsme._id).lean<any>();
    expect(paidMsme.amountResidual).toBe(0);
    expect(paidMsme.paymentState).toBe("paid");

    // §67.18.1 / GT-TAX-01 + Guard I-24
    const taxCase = await createTaxCase(T, {
      caseNumber: "GST-SCN-2526-01",
      authority: "GST",
      periodLabel: "FY 2025-26",
      noticeType: "scn",
      taxMinor: 100_000_00, // ₹10.00L
      interestMinor: 32_000_00, // ₹3.20L
      penaltyMinor: 10_000_00, // ₹1.00L
      userId: creatorId,
    });
    const assessed = await assessTaxCase(T, String(taxCase._id), { probableTaxMinor: 40_000_00 });
    expect(assessed.probableInterestMinor).toBe(12_800_00);
    expect(assessed.contingentMinor).toBe(89_200_00); // ₹8.92L

    // I-24 rejects tax demand without case or targeting expense
    await expect(
      postTaxDemandPayment(T, {
        targetAccountId: String(depositAcct._id),
        bankAccountId: String(bank._id),
        amountMinor: 6_000_00,
        kind: "pre_deposit",
        date: new Date("2025-12-10T06:30:00Z"),
        userId: creatorId,
      }),
    ).rejects.toMatchObject({ code: "I_24_TAX_CASE_REQUIRED" });
    await expect(
      postTaxDemandPayment(T, {
        taxCaseId: String(taxCase._id),
        targetAccountId: String(expPower._id),
        bankAccountId: String(bank._id),
        amountMinor: 6_000_00,
        kind: "drc03",
        date: new Date("2025-12-10T06:30:00Z"),
        userId: creatorId,
      }),
    ).rejects.toMatchObject({ code: "I_24_NO_EXPENSE_POSTING" });
    await expect(
      postTaxDemandPayment(T, {
        taxCaseId: String(taxCase._id),
        targetAccountId: String(rev._id),
        bankAccountId: String(bank._id),
        amountMinor: 6_000_00,
        kind: "drc03",
        date: new Date("2025-12-10T06:30:00Z"),
        userId: creatorId,
      }),
    ).rejects.toMatchObject({ code: "I_24_NO_INCOME_POSTING" });
    // Guard I-24 also blocks direct origin="tax" journal posting to expense/income
    await expect(
      createPostedJournalEntry({
        tenantId: T,
        origin: "tax",
        voucherType: VOUCHER_TYPE.PAYMENT,
        header: { journalType: "bank", date: new Date("2025-12-10T06:30:00Z"), ref: "DIRECT-TAX-EXP" },
        lineIds: [
          { accountId: expPower._id, debit: 1000, credit: 0, label: "Illegal tax expense" },
          { accountId: bank._id, debit: 0, credit: 1000, label: "Bank" },
        ],
        createdBy: creatorId,
      }),
    ).rejects.toBeInstanceOf(PostingRuleError);

    // Valid 10% appeal pre-deposit (₹0.60L) + DRC-03 settlement (₹5.28L) + appeal win
    await postTaxDemandPayment(T, {
      taxCaseId: String(taxCase._id),
      targetAccountId: String(depositAcct._id),
      bankAccountId: String(bank._id),
      amountMinor: 6_000_00,
      kind: "pre_deposit",
      date: new Date("2025-12-10T06:30:00Z"),
      userId: creatorId,
    });
    await postTaxDemandPayment(T, {
      taxCaseId: String(taxCase._id),
      targetAccountId: String(provisionAcct._id),
      bankAccountId: String(bank._id),
      amountMinor: 52_800_00,
      kind: "drc03",
      date: new Date("2025-12-12T06:30:00Z"),
      userId: creatorId,
    });
    const won = await resolveTaxCaseOutcome(T, String(taxCase._id), "won", {
      targetAccountId: String(refundAcct._id),
      depositAccountId: String(depositAcct._id),
      date: new Date("2026-01-20T06:30:00Z"),
      userId: creatorId,
    });
    expect(won.taxCase.refundReceivableMinor).toBe(6_000_00);
    expect(won.taxCase.contingentMinor).toBe(0);
    expect(won.taxCase.stage).toBe("won");

    // Clean close FY 2025-26 & check F20 reverse route never returns 500 when locked (returns 403/422)
    await closeFiscalYear(T, "2025-26", { userId: approverId, userRole: "admin" });
    const postedJe = await JournalEntry.findOne({ tenantId: T, "header.ref": "PWR-SMALL" }).lean<any>();
    vi.mocked(auth).mockResolvedValue({ user: { id: approverId, tenantId: T, role: "admin" } } as any);
    const revRes = await reversePost(
      new Request(`http://localhost/api/finance/journal-entries/${postedJe._id}/reverse`, { method: "POST" }) as any,
      { params: Promise.resolve({ id: String(postedJe._id) }) },
    );
    expect([200, 403, 409, 422]).toContain(revRes.status);
  }, 60_000);
});

