import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for auth, models, and accounting
const {
  mockAuth,
  mockPayrollFindOne,
  mockAccountFindOne,
  mockAccountCreate,
  mockCreatePostedJournalEntry,
  mockAssertTransactionNotLocked,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPayrollFindOne: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockAccountCreate: vi.fn(),
  mockCreatePostedJournalEntry: vi.fn(),
  mockAssertTransactionNotLocked: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: mockAssertTransactionNotLocked,
  TransactionLockError: class TransactionLockError extends Error {},
}));
vi.mock("@/lib/accounting/posting", () => ({
  createPostedJournalEntry: mockCreatePostedJournalEntry,
}));
vi.mock("@/models/hr/Payroll", () => ({
  default: {
    findOne: mockPayrollFindOne,
  },
}));
vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: mockAccountFindOne,
    create: mockAccountCreate,
  },
}));
vi.mock("@/models/hr/Employee", () => ({ default: { find: vi.fn() } }));
vi.mock("@/models/hr/Attendance", () => ({ default: { find: vi.fn(), updateMany: vi.fn() } }));
vi.mock("@/models/finance/JournalEntry", () => ({ default: { find: vi.fn() } }));

import { PATCH as updatePayroll } from "@/app/api/hr/payroll/[id]/route";

class MockPayrollDoc {
  [key: string]: any;
  constructor(data: any) {
    Object.assign(this, data);
    this._id = data._id || "pr_mock_1";
    this.status = data.status || "reviewed";
    this.save = vi.fn().mockResolvedValue(this);
    this.markModified = vi.fn();
  }
}

function makeReq(url: string, opts: { method?: string; body?: any } = {}) {
  const req = new Request(url, {
    method: opts.method || "PATCH",
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }) as any;
  req.nextUrl = new URL(url);
  return req;
}

const mockSession = (tenantId = "tenant-qa-5100", role = "admin") => ({
  user: { id: "user_qa_1", email: "admin@qa.com", role, tenantId },
});

describe("Payroll Account 5100 Fallback & Classification Investigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(mockSession());
    mockAssertTransactionNotLocked.mockResolvedValue(undefined);
  });

  // ── Scenario 1: Tenant with standard Salary Expense account 5200 ─────────────
  it("Scenario 1: Tenant with standard Salary Expense 5200 correctly binds to account 5200", async () => {
    const doc = new MockPayrollDoc({
      _id: "pr_scen_1",
      tenantId: "tenant-scen-1",
      payrollCode: "PR-SCEN-01",
      status: "reviewed",
      totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 },
    });
    mockPayrollFindOne.mockResolvedValueOnce(doc);

    // Standard chart: Salary Expense is code 5200
    mockAccountFindOne.mockImplementation(({ name }: any) => {
      if (/salary.*expense/i.test(name?.$regex?.source || "")) {
        return {
          _id: "acc_standard_5200",
          code: "5200",
          name: "Salary Expense",
          account_type: "expense",
          internal_group: "expense",
        };
      }
      if (/salary.*payable/i.test(name?.$regex?.source || "")) {
        return {
          _id: "acc_pay_p005",
          code: "Payroll-005",
          name: "Salary Payable",
          account_type: "liability_current",
        };
      }
      return null;
    });

    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_1" });

    const res = await updatePayroll(
      makeReq("http://localhost/api/hr/payroll/pr_scen_1", { body: { status: "approved" } }),
      { params: Promise.resolve({ id: "pr_scen_1" }) },
    );

    expect(res.status).toBe(200);
    expect(mockAccountCreate).not.toHaveBeenCalled(); // No fallback needed
    expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        lineIds: expect.arrayContaining([
          expect.objectContaining({
            accountId: "acc_standard_5200",
            debit: 125000,
            credit: 0,
          }),
        ]),
      }),
    );
  });

  // ── Scenario 2: Tenant where Salary Expense account is missing ───────────────
  it("Scenario 2: Tenant with missing Salary Expense triggers fallback creation of code 5100", async () => {
    const doc = new MockPayrollDoc({
      _id: "pr_scen_2",
      tenantId: "tenant-scen-2",
      payrollCode: "PR-SCEN-02",
      status: "reviewed",
      totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 },
    });
    mockPayrollFindOne.mockResolvedValueOnce(doc);

    // Salary expense missing
    mockAccountFindOne.mockImplementation(({ name }: any) => {
      if (/salary.*expense/i.test(name?.$regex?.source || "")) {
        return null; // Missing
      }
      if (/salary.*payable/i.test(name?.$regex?.source || "")) {
        return { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" };
      }
      return null;
    });

    // Fallback creates account with code 5100
    mockAccountCreate.mockImplementation(async (payload: any) => {
      return {
        _id: "acc_created_fallback_5100",
        ...payload,
      };
    });

    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_2" });

    const res = await updatePayroll(
      makeReq("http://localhost/api/hr/payroll/pr_scen_2", { body: { status: "approved" } }),
      { params: Promise.resolve({ id: "pr_scen_2" }) },
    );

    expect(res.status).toBe(200);
    // REPRODUCTION PROOF: Fallback hardcodes code: "5100" and name: "Salary Expense"
    expect(mockAccountCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "5100",
        name: "Salary Expense",
        account_type: "expense",
        internal_group: "expense",
      }),
    );
    expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        lineIds: expect.arrayContaining([
          expect.objectContaining({
            accountId: "acc_created_fallback_5100",
            debit: 125000,
            credit: 0,
          }),
        ]),
      }),
    );
  });

  // ── Scenario 3: Differently named account ("Salaries and Employee Wages") ────
  it("Scenario 3: Tenant with account named 'Salaries and Employee Wages' fails regex match and creates duplicate 5100", async () => {
    const doc = new MockPayrollDoc({
      _id: "pr_scen_3",
      tenantId: "tenant-scen-3",
      payrollCode: "PR-SCEN-03",
      status: "reviewed",
      totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 },
    });
    mockPayrollFindOne.mockResolvedValueOnce(doc);

    // Feature seeder account name: "Salaries and Employee Wages" (does not match /salary.*expense/i)
    const existingAccounts = [
      { _id: "acc_wages_5210", code: "5210", name: "Salaries and Employee Wages", account_type: "expense" },
      { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable", account_type: "liability_current" },
    ];

    mockAccountFindOne.mockImplementation(({ name }: any) => {
      const regex = name?.$regex;
      if (!regex) return null;
      return existingAccounts.find((a) => regex.test(a.name)) || null;
    });

    mockAccountCreate.mockImplementation(async (payload: any) => ({
      _id: "acc_created_dup_5100",
      ...payload,
    }));

    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_3" });

    const res = await updatePayroll(
      makeReq("http://localhost/api/hr/payroll/pr_scen_3", { body: { status: "approved" } }),
      { params: Promise.resolve({ id: "pr_scen_3" }) },
    );

    expect(res.status).toBe(200);
    // Because "Salaries and Employee Wages" does not contain "expense", regex failed to match
    // and route created a duplicate code 5100 "Salary Expense"
    expect(mockAccountCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "5100",
        name: "Salary Expense",
      }),
    );
  });

  // ── Scenario 4: Tenant with existing COGS account 5100 ────────────────────────
  it("Scenario 4: Tenant with existing COGS 5100 experiences duplicate code collision if fallback fires", async () => {
    const doc = new MockPayrollDoc({
      _id: "pr_scen_4",
      tenantId: "tenant-scen-4",
      payrollCode: "PR-SCEN-04",
      status: "reviewed",
      totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 },
    });
    mockPayrollFindOne.mockResolvedValueOnce(doc);

    // Tenant has COGS (5100), but no account matching /salary.*expense/i
    mockAccountFindOne.mockImplementation(({ name }: any) => {
      if (/salary.*expense/i.test(name?.$regex?.source || "")) return null;
      if (/salary.*payable/i.test(name?.$regex?.source || "")) {
        return { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" };
      }
      return null;
    });

    // When Account.create({ code: "5100", ... }) runs in MongoDB with unique index on { tenantId, code },
    // it rejects with MongoServerError E11000 duplicate key error.
    mockAccountCreate.mockRejectedValueOnce(
      new Error("E11000 duplicate key error collection: accounts index: tenantId_1_code_1 dup key: { tenantId: 'tenant-scen-4', code: '5100' }"),
    );

    const res = await updatePayroll(
      makeReq("http://localhost/api/hr/payroll/pr_scen_4", { body: { status: "approved" } }),
      { params: Promise.resolve({ id: "pr_scen_4" }) },
    );

    // Payroll approval fails with HTTP 400 because account creation threw duplicate code error
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("Payroll accounting failed");
    expect(body.error).toContain("E11000 duplicate key error");
  });

  // ── Scenario 5 & 6: Report classification impact (Direct vs Operating Expense) ─
  it("Scenario 5 & 6: Documents P&L classification impact when code 5100 is shared vs separated", () => {
    // Under standard Chart of Accounts:
    // 5100 is "expense_direct_cost" (COGS)
    // 5200 is "expense" (Salary Expense)
    const revenue = 500000;
    const cogsValue = 200000;
    const salaryValue = 125000;
    const otherExpenses = 50000;

    // Case A: Correct separation (5100 = COGS, 5200 = Salaries)
    const grossProfitA = revenue - cogsValue; // 300,000
    const operatingExpensesA = salaryValue + otherExpenses; // 175,000
    const netProfitA = grossProfitA - operatingExpensesA; // 125,000

    // Case B: Fallback conflation (5100 includes both COGS and Salaries as direct costs)
    const conflatedDirectCostB = cogsValue + salaryValue; // 325,000
    const grossProfitB = revenue - conflatedDirectCostB; // 175,000 (Deflated by ₹125,000!)
    const operatingExpensesB = otherExpenses; // 50,000 (Understated by ₹125,000!)
    const netProfitB = grossProfitB - operatingExpensesB; // 125,000 (Mathematically identical)

    // Mathematical assertions
    expect(netProfitA).toBe(netProfitB); // Bottom-line invariant holds
    expect(grossProfitA - grossProfitB).toBe(salaryValue); // Gross profit is distorted by exactly salaryValue
    expect(operatingExpensesA - operatingExpensesB).toBe(salaryValue); // Operating expenses understated by salaryValue
  });
});

