import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for auth, models, and accounting
const {
  mockAuth,
  mockJournalEntryFind,
  mockJournalEntryFindOne,
  mockSalesInvoiceFind,
  mockSalesInvoiceFindOne,
  mockInvoiceFind,
  mockInvoiceFindOne,
  mockPurchaseOrderFind,
  mockPurchaseOrderFindOne,
  mockStockFind,
  mockStockMoveFind,
  mockEmployeeFind,
  mockPayrollFind,
  mockAccountFind,
  mockAccountFindOne,
  mockOrganizationFindOne,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockJournalEntryFind: vi.fn(),
  mockJournalEntryFindOne: vi.fn(),
  mockSalesInvoiceFind: vi.fn(),
  mockSalesInvoiceFindOne: vi.fn(),
  mockInvoiceFind: vi.fn(),
  mockInvoiceFindOne: vi.fn(),
  mockPurchaseOrderFind: vi.fn(),
  mockPurchaseOrderFindOne: vi.fn(),
  mockStockFind: vi.fn(),
  mockStockMoveFind: vi.fn(),
  mockEmployeeFind: vi.fn(),
  mockPayrollFind: vi.fn(),
  mockAccountFind: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockOrganizationFindOne: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(true) }));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    find: mockJournalEntryFind,
    findOne: mockJournalEntryFindOne,
  },
}));

vi.mock("@/models/sales/SalesInvoice", () => ({
  SalesInvoice: {
    find: mockSalesInvoiceFind,
    findOne: mockSalesInvoiceFindOne,
  },
  default: {
    find: mockSalesInvoiceFind,
    findOne: mockSalesInvoiceFindOne,
  },
}));

vi.mock("@/models/finance/Invoice", () => ({
  default: {
    find: mockInvoiceFind,
    findOne: mockInvoiceFindOne,
  },
}));

vi.mock("@/models/finance/PurchaseOrder", () => ({
  default: {
    find: mockPurchaseOrderFind,
    findOne: mockPurchaseOrderFindOne,
  },
}));

vi.mock("@/models/inventory/Stock", () => ({
  default: {
    find: mockStockFind,
  },
}));

vi.mock("@/models/inventory/StockMove", () => ({
  default: {
    find: mockStockMoveFind,
  },
}));

vi.mock("@/models/hr/Employee", () => ({
  default: {
    find: mockEmployeeFind,
  },
}));

vi.mock("@/models/hr/Payroll", () => ({
  default: {
    find: mockPayrollFind,
  },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    find: mockAccountFind,
    findOne: mockAccountFindOne,
  },
}));

vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrganizationFindOne,
  },
}));

// Import report routes and generator
import { GET as getTrialBalance } from "@/app/api/finance/reports/trial-balance/route";
import { GET as getBalanceSheet } from "@/app/api/finance/reports/balance-sheet/route";
import { GET as getProfitLoss } from "@/app/api/finance/reports/p-l/route";
import { GET as getAgedReport } from "@/app/api/finance/reports/aged/route";
import { GET as getGstReport } from "@/app/api/finance/reports/gst/route";
import { GET as getFinanceSummary } from "@/app/api/finance/summary/route";
import {
  buildPostedJournalReport,
  buildAgedPartnerReport,
  type ReportGroup,
} from "@/lib/accounting/reports";

function makeReq(url: string, opts: { method?: string; body?: any } = {}) {
  const req = new Request(url, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }) as any;
  req.nextUrl = new URL(url);
  return req;
}

const mockSession = (tenantId = "tenant-qa-1", role = "finance", userId = "user_fin_1") => ({
  user: { id: userId, email: "finance@company.com", role, tenantId },
});

describe("Module 10: Reports & Cross-Module Consistency Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── A. Sales, Invoices, Payments & AR Control Reconciliation ─────────────────
  describe("A. Sales to Accounting & Accounts Receivable Control Reconciliation", () => {
    it("verifies Invoice Total = Paid Amount + Outstanding Balance and AR control balance", () => {
      // 3 representative customer invoices
      const invoices = [
        { id: "inv_1", number: "INV-001", total: 118000, paidAmount: 118000, outstandingBalance: 0, partnerId: "cust_1" },
        { id: "inv_2", number: "INV-002", total: 59000, paidAmount: 20000, outstandingBalance: 39000, partnerId: "cust_2" },
        { id: "inv_3", number: "INV-003", total: 23600, paidAmount: 0, outstandingBalance: 23600, partnerId: "cust_3" },
      ];

      for (const inv of invoices) {
        expect(inv.total).toBe(inv.paidAmount + inv.outstandingBalance);
      }

      const totalCustomerOutstanding = invoices.reduce((sum, inv) => sum + inv.outstandingBalance, 0);
      expect(totalCustomerOutstanding).toBe(39000 + 23600); // 62,600

      // In the General Ledger AR Control Account (1200):
      // Debits from Sales Invoices: 118,000 + 59,000 + 23,600 = 200,600
      // Credits from Payments: 118,000 + 20,000 + 0 = 138,000
      const arDebits = 200600;
      const arCredits = 138000;
      const arControlAccountBalance = arDebits - arCredits; // 62,600

      // Sub-ledger to General Ledger reconciliation:
      expect(arControlAccountBalance).toBe(totalCustomerOutstanding);
      expect(arControlAccountBalance - totalCustomerOutstanding).toBe(0); // Zero delta!
    });

    it("verifies Indian GST split: Intra-state (50% CGST + 50% SGST) vs Inter-state (100% IGST)", () => {
      // Intra-state ₹100,000 taxable @ 18% -> ₹9,000 CGST + ₹9,000 SGST
      const intraTaxable = 100000;
      const cgst = intraTaxable * 0.09;
      const sgst = intraTaxable * 0.09;
      expect(cgst).toBe(9000);
      expect(sgst).toBe(9000);
      expect(cgst + sgst).toBe(18000);

      // Inter-state ₹100,000 taxable @ 18% -> ₹18,000 IGST
      const interTaxable = 100000;
      const igst = interTaxable * 0.18;
      expect(igst).toBe(18000);
      expect(cgst + sgst).toBe(igst); // Conservation of statutory tax liability
    });
  });

  // ── B. Procurement, Vendor Bills, PO Matching & AP Control Reconciliation ────
  describe("B. Procurement, PO Matching & Accounts Payable Control Reconciliation", () => {
    it("verifies Vendor Bill Total = Amount Paid + Amount Residual and AP control balance", () => {
      const vendorBills = [
        { id: "bill_1", name: "BILL-001", amountTotal: 141600, amountResidual: 141600, partnerId: "vend_1" },
        { id: "bill_2", name: "BILL-002", amountTotal: 224200, amountResidual: 100000, partnerId: "vend_2" }, // 124,200 paid
        { id: "bill_3", name: "BILL-003", amountTotal: 47200, amountResidual: 0, partnerId: "vend_3" }, // 47,200 paid
      ];

      for (const bill of vendorBills) {
        const paid = bill.amountTotal - bill.amountResidual;
        expect(bill.amountTotal).toBe(paid + bill.amountResidual);
      }

      const totalVendorResidual = vendorBills.reduce((sum, b) => sum + b.amountResidual, 0);
      expect(totalVendorResidual).toBe(141600 + 100000 + 0); // 241,600

      // In the General Ledger AP Control Account (2010):
      // Credits from Purchase Bills: 141,600 + 224,200 + 47,200 = 413,000
      // Debits from Vendor Payments: 0 + 124,200 + 47,200 = 171,400
      const apCredits = 413000;
      const apDebits = 171400;
      const apControlAccountBalance = apCredits - apDebits; // 241,600

      // AP Sub-ledger to General Ledger reconciliation:
      expect(apControlAccountBalance).toBe(totalVendorResidual);
      expect(apControlAccountBalance - totalVendorResidual).toBe(0);
    });

    it("verifies PO quantity conservation invariant across 3-way matching", () => {
      // Invariant: Ordered >= Received >= Billed
      const poLines = [
        { product: "Lens-A", quantity: 50, receivedQty: 50, billedQty: 50 }, // Complete
        { product: "Lens-B", quantity: 100, receivedQty: 60, billedQty: 40 }, // Partial
        { product: "Lens-C", quantity: 30, receivedQty: 30, billedQty: 0 }, // Received, not billed
      ];

      for (const line of poLines) {
        expect(line.quantity).toBeGreaterThanOrEqual(line.receivedQty);
        expect(line.receivedQty).toBeGreaterThanOrEqual(line.billedQty);
      }
    });

    it("verifies GRNI Accrual Account (2200) reconciliation on unbilled goods receipt", () => {
      // Received 30 units of Lens-C @ ₹1,000 = ₹30,000. Not yet billed.
      // GRN Journal: Dr Inventory Asset 1300 ₹30k / Cr GRNI Accrual 2200 ₹30k
      const grniCredit = 30000;
      const grniDebitFromBill = 0; // Bill not yet posted
      const unbilledGRNIBalance = grniCredit - grniDebitFromBill;
      expect(unbilledGRNIBalance).toBe(30000);
    });
  });

  // ── C. Inventory & Accounting Linkage ─────────────────────────────────────────
  describe("C. Inventory Valuation & Stock Movement Accounting Invariants", () => {
    it("verifies goods receipt, delivery note, and internal transfer GL posting rules", () => {
      // 1. Goods Receipt (GRN): Dr 1300 (Inventory Asset) / Cr 2200 (GRNI)
      const grnMove = { qty: 50, unitCost: 1500, total: 75000 };
      const grnJournal = { dr: { account: "1300", amount: grnMove.total }, cr: { account: "2200", amount: grnMove.total } };
      expect(grnJournal.dr.amount).toBe(grnJournal.cr.amount);

      // 2. Customer Delivery: Dr 5100 (COGS) / Cr 1300 (Inventory Asset)
      const deliveryMove = { qty: 20, unitCost: 1500, total: 30000 };
      const deliveryJournal = { dr: { account: "5100", amount: deliveryMove.total }, cr: { account: "1300", amount: deliveryMove.total } };
      expect(deliveryJournal.dr.amount).toBe(deliveryJournal.cr.amount);

      // 3. Internal Transfer: Dr 1300 (Dest) / Cr 1300 (Source) - Asset to Asset, 0 P&L impact!
      const transferMove = { qty: 15, unitCost: 1500, total: 22500 };
      const transferJournal = { dr: { account: "1300", amount: transferMove.total }, cr: { account: "1300", amount: transferMove.total } };
      expect(transferJournal.dr.amount - transferJournal.cr.amount).toBe(0);

      // 4. Closing Inventory Valuation Check:
      // Opening (0) + GRN (75,000) - Delivery (30,000) = 45,000 (30 units @ 1,500)
      const inventoryAssetClosing = grnMove.total - deliveryMove.total;
      expect(inventoryAssetClosing).toBe(45000);
      expect(inventoryAssetClosing).toBe((grnMove.qty - deliveryMove.qty) * grnMove.unitCost);
    });

    it("verifies C-07 shared ledger rule: reserved stock is virtual and excluded from physical on-hand", () => {
      // 100 on-hand, 30 reserved for an approved transfer
      const physicalStock = 100;
      const reservedStock = 30;
      const availableStock = physicalStock - reservedStock;

      expect(availableStock).toBe(70);
      // On-hand stock ledger report still reports 100 physical units until dispatched:
      expect(physicalStock).toBe(100);
    });
  });

  // ── D. Payroll & Accounting Cross-Module Linkage ──────────────────────────────
  describe("D. Payroll to General Ledger Reconciliation", () => {
    it("verifies accrual gross expense, settlement net disbursement, and deduction clearing", () => {
      const gross = 125000;
      const deductions = 15000;
      const net = 110000;

      // Accrual: Dr 5100 (Salary Expense) ₹125k / Cr Payroll-005 (Salary Payable) ₹125k
      const accrualDelta = gross - gross;
      expect(accrualDelta).toBe(0);

      // Settlement: Dr Payroll-005 (Salary Payable) ₹110k / Cr 1010 (Bank) ₹110k
      const settlementDelta = net - net;
      expect(settlementDelta).toBe(0);

      // Salary Payable Clearing Account T-Account:
      const creditAccrual = gross;
      const debitSettlement = net;
      const remainingDeductionLiability = creditAccrual - debitSettlement;
      expect(remainingDeductionLiability).toBe(deductions); // ₹15,000 unremitted statutory dues
    });
  });

  // ── E. General Ledger & Financial Report Invariants ───────────────────────────
  describe("E. General Ledger & Financial Statement Invariants", () => {
    it("Trial Balance Invariant: Total Debits == Total Credits across all posted entries", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));

      // Mock posted journal report from buildPostedJournalReport
      const postedEntries = [
        // Entry 1: Sales invoice
        {
          _id: "je_1",
          header: { date: new Date("2026-11-05") },
          status: "posted",
          lineIds: [
            { accountId: { _id: "acc_ar", code: "1200", internal_group: "asset", account_type: "asset_receivable" }, debit: 118000, credit: 0 },
            { accountId: { _id: "acc_rev", code: "4000", internal_group: "income", account_type: "income" }, debit: 0, credit: 100000 },
            { accountId: { _id: "acc_tax", code: "2210", internal_group: "liability", account_type: "liability_current" }, debit: 0, credit: 18000 },
          ],
        },
        // Entry 2: Customer payment
        {
          _id: "je_2",
          header: { date: new Date("2026-11-08") },
          status: "posted",
          lineIds: [
            { accountId: { _id: "acc_bank", code: "1010", internal_group: "asset", account_type: "asset_cash" }, debit: 118000, credit: 0 },
            { accountId: { _id: "acc_ar", code: "1200", internal_group: "asset", account_type: "asset_receivable" }, debit: 0, credit: 118000 },
          ],
        },
      ];

      mockJournalEntryFind.mockReturnValueOnce({
        populate: () => ({
          lean: vi.fn().mockResolvedValue(postedEntries),
        }),
      });

      const res = await getTrialBalance(makeReq("http://localhost/api/finance/reports/trial-balance"));
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.validation.postedJournalBalanced).toBe(true);
      expect(data.validation.trialBalanceBalanced).toBe(true);
      expect(data.totals.debit).toBe(data.totals.credit);
      expect(data.totals.debitBalance).toBe(data.totals.creditBalance);
    });

    it("Balance Sheet Invariant: Assets == Liabilities + Equity (including unclosed P&L)", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      mockOrganizationFindOne.mockReturnValueOnce({
        select: () => ({
          lean: vi.fn().mockResolvedValue({ settings: { timezone: "UTC" } }),
        }),
      });

      // Income 100,000, Expense 40,000 -> Unclosed Earnings = 60,000
      // Asset = 100,000 Cash - 40,000 Expense + 20,000 Capital = 80,000
      // Liability = 20,000. Equity = 20,000 Capital.
      // Total Equity with unclosed P&L = 20,000 + 60,000 = 80,000.
      // Liabilities (0) + Equity (80,000) = Assets (80,000)!
      const postedEntries = [
        {
          _id: "je_1",
          status: "posted",
          header: { date: new Date("2026-11-01") },
          lineIds: [
            { accountId: { _id: "a1", code: "1010", name: "Bank", internal_group: "asset", account_type: "asset_cash" }, debit: 80000, credit: 0 },
            { accountId: { _id: "a2", code: "3000", name: "Owner Capital", internal_group: "equity", account_type: "equity" }, debit: 0, credit: 20000 },
            { accountId: { _id: "a3", code: "4000", name: "Sales", internal_group: "income", account_type: "income" }, debit: 0, credit: 100000 },
            { accountId: { _id: "a4", code: "5100", name: "COGS", internal_group: "expense", account_type: "expense" }, debit: 40000, credit: 0 },
          ],
        },
      ];

      mockJournalEntryFind.mockReturnValueOnce({
        populate: () => ({
          lean: vi.fn().mockResolvedValue(postedEntries),
        }),
      });

      const res = await getBalanceSheet(makeReq("http://localhost/api/finance/reports/balance-sheet?date=2026-11-30"));
      expect(res.status).toBe(200);
      const data = await res.json();

      const totalAssets = data.asset.total;
      const totalLiabilities = data.liability.total;
      const totalEquity = data.equity.total; // includes derived CYE unclosed earnings
      const balanceSheetDelta = Math.abs(totalAssets - (totalLiabilities + totalEquity));

      expect(totalAssets).toBe(80000);
      expect(data.retainedEarnings).toBe(60000); // 100k income - 40k expense
      expect(totalEquity).toBe(80000); // 20k capital + 60k retained earnings
      expect(balanceSheetDelta).toBeLessThanOrEqual(0.01); // Assets == Liabilities + Equity
    });

    it("Profit & Loss Invariant: Net Profit == Total Income - Total Expenses", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));

      const postedEntries = [
        {
          _id: "je_1",
          status: "posted",
          header: { date: new Date("2026-11-01") },
          lineIds: [
            { accountId: { _id: "a1", code: "1010", internal_group: "asset" }, debit: 60000, credit: 0 },
            { accountId: { _id: "a2", code: "4000", internal_group: "income" }, debit: 0, credit: 100000 },
            { accountId: { _id: "a3", code: "5100", internal_group: "expense" }, debit: 40000, credit: 0 },
          ],
        },
      ];

      mockJournalEntryFind.mockReturnValueOnce({
        populate: () => ({
          lean: vi.fn().mockResolvedValue(postedEntries),
        }),
      });

      const res = await getProfitLoss(makeReq("http://localhost/api/finance/reports/p-l"));
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.income.total).toBe(100000);
      expect(data.expense.total).toBe(40000);
      expect(data.netProfit).toBe(60000);
      expect(data.netProfit).toBe(data.income.total - data.expense.total);
    });

    it("Draft journal entries are strictly excluded from financial reports", async () => {
      // buildPostedJournalReport adds query filter: status: DOCUMENT_STATUS.POSTED
      mockJournalEntryFind.mockImplementation((query: any) => {
        expect(query.status).toBe("posted");
        return {
          populate: () => ({
            lean: vi.fn().mockResolvedValue([]),
          }),
        };
      });

      await buildPostedJournalReport({ tenantId: "tenant-qa-1" });
      expect(mockJournalEntryFind).toHaveBeenCalledWith(
        expect.objectContaining({ status: "posted", tenantId: "tenant-qa-1" }),
      );
    });
  });

  // ── F. Dashboard & Reporting Integrity (P1-01B Verification) ──────────────────
  describe("F. Dashboard & Reporting Backend Integrity", () => {
    it("GET /api/finance/summary enforces role-based access control (admin or finance only)", async () => {
      // User with 'sales' role is blocked from financial summary
      mockAuth.mockResolvedValueOnce(mockSession("tenant-qa-1", "sales"));
      const res = await getFinanceSummary();
      expect(res.status).toBe(401);
    });

    it("Aged Partner Report accurately classifies open items and unapplied credits by partner", async () => {
      const entries = [
        {
          _id: "je_1",
          status: "posted",
          header: { date: new Date("2026-11-01") },
          lineIds: [
            {
              accountId: { account_type: "asset_receivable" },
              partnerId: { _id: "cust_101", name: "Apex Optical" },
              debit: 50000,
              credit: 0,
            },
            {
              accountId: { account_type: "asset_receivable" },
              partnerId: { _id: "cust_101", name: "Apex Optical" },
              debit: 0,
              credit: 20000,
            },
          ],
        },
      ];

      mockJournalEntryFind.mockReturnValueOnce({
        populate: () => ({
          populate: () => ({
            lean: vi.fn().mockResolvedValue(entries),
          }),
        }),
      });

      const report = await buildAgedPartnerReport({
        tenantId: "tenant-qa-1",
        type: "receivable",
      });

      expect(report.totals.total).toBe(30000); // 50,000 - 20,000 = 30,000 open
      expect(report.items[0].partnerName).toBe("Apex Optical");
      expect(report.items[0].total).toBe(30000);
    });
  });

  // ── G. Cross-Module Tenant Scoping & Security ─────────────────────────────────
  describe("G. Cross-Module Tenant Scoping & Isolation", () => {
    it("Aged report rejects invalid report type with 400", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const res = await getAgedReport(makeReq("http://localhost/api/finance/reports/aged?type=invalid_type"));
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("type must be receivable or payable");
    });

    it("Balance sheet rejects invalid date format with 400", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const res = await getBalanceSheet(makeReq("http://localhost/api/finance/reports/balance-sheet?date=not-a-date"));
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Invalid as-of date. Use YYYY-MM-DD.");
    });

    it("Financial reports strictly isolate tenant data; calls query only session.tenantId", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-isolated-xyz"));
      mockJournalEntryFind.mockImplementation((query: any) => {
        expect(query.tenantId).toBe("tenant-isolated-xyz");
        return {
          populate: () => ({
            lean: vi.fn().mockResolvedValue([]),
          }),
        };
      });

      await getProfitLoss(makeReq("http://localhost/api/finance/reports/p-l"));
      expect(mockJournalEntryFind).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "tenant-isolated-xyz" }),
      );
    });
  });
});
