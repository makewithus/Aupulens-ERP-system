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
// Party names come from real records: covered by tests/purchase/cor25_26.testdb.test.ts.
vi.mock("@/lib/accounting/journalParties", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadJournalParties: async (entries: unknown[]) => entries,
  loadDocParties: async (docs: unknown[]) => docs,
}));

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

  // QA-02 (2026-11-15): sections A-D (8 tests) were removed. They ran no application code: each compared hand-typed
  // numbers with each other (e.g. "AR control = 200600 - 138000" against a typed outstanding total, "gross - gross = 0"),
  // so they could not fail and did not establish any subledger-to-GL reconciliation. Section D also labelled code 5100
  // as Salary Expense, which is COGS on the legacy chart (Acc-5100). Real coverage for those areas:
  //   - payments vs invoice rows vs receipt journals: tests/sales/paymentConcurrencyC46.testdb.test.ts (DB);
  //   - PO quantities and billedQty: tests/finance/procurementMatching.testdb.test.ts, poMatchConcurrency.testdb (DB);
  //   - payroll salary accounts: tests/hr/payrollSalaryExpenseAccount.testdb.test.ts (DB);
  //   - on-hand vs reserved stock: tests/inventory/stockQuantity.test.ts (unit, real helpers).
  // No automated test reconciles AR/AP subledgers to the GL control accounts on persisted data: NOT TESTED.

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
          lean: vi.fn().mockResolvedValue(entries),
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
