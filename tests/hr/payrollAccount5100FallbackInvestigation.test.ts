import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for auth, models, and accounting
const {
  mockAuth,
  mockPayrollFindOne,
  mockAccountFindOne,
  mockAccountFind,
  mockAccountCreate,
  mockCreatePostedJournalEntry,
  mockAssertTransactionNotLocked,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPayrollFindOne: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockAccountFind: vi.fn(),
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
    find: mockAccountFind,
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

  // Acc-5100 (fixed 2026-11-15): scenarios 1-4 first reproduced the 5100 fallback; they now assert the fix. The route picks
  // the Salary Expense account from all name matches (Account.find) and never creates one.
  const approve = (id: string) =>
    updatePayroll(makeReq(`http://localhost/api/hr/payroll/${id}`, { body: { status: "approved" } }), { params: Promise.resolve({ id }) });
  const withAccounts = (accounts: any[]) => {
    mockAccountFind.mockImplementation(({ name }: any) => ({ lean: async () => accounts.filter((a) => name.$regex.test(a.name)) }));
    mockAccountFindOne.mockImplementation(({ name }: any) => accounts.find((a) => name?.$regex?.test(a.name)) || null);
  };
  const payrollDoc = (id: string) => {
    const doc = new MockPayrollDoc({ _id: id, payrollCode: `PR-${id}`, status: "reviewed", totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 } });
    mockPayrollFindOne.mockResolvedValueOnce(doc);
    return doc;
  };
  const PAYABLE = { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable", account_type: "liability_current", internal_group: "liability" };
  const COGS = { _id: "acc_cogs_5100", code: "5100", name: "Cost of Goods Sold (COGS)", account_type: "expense_direct_cost" };

  it("Scenario 1: standard chart binds to Salary Expense 5200", async () => {
    payrollDoc("s1");
    withAccounts([COGS, { _id: "acc_standard_5200", code: "5200", name: "Salary Expense", account_type: "expense" }, PAYABLE]);
    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_1" });
    const res = await approve("s1");
    expect(res.status).toBe(200);
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(expect.objectContaining({
      lineIds: [
        expect.objectContaining({ accountId: "acc_standard_5200", debit: 125000, credit: 0 }),
        expect.objectContaining({ accountId: "acc_pay_p005", debit: 0, credit: 125000 }),
      ],
    }));
  });

  it("Scenario 2: missing Salary Expense is refused with a clear error; no account is created", async () => {
    const doc = payrollDoc("s2");
    withAccounts([PAYABLE]);
    const res = await approve("s2");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("no Salary Expense account found");
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("Scenario 3: 'Salaries and Employee Wages' (feature chart) is selected; no 5100 is created", async () => {
    payrollDoc("s3");
    withAccounts([{ _id: "acc_wages", code: "SYS-1", name: "Salaries and Employee Wages" }, PAYABLE]);
    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_3" });
    const res = await approve("s3");
    expect(res.status).toBe(200);
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry.mock.calls[0][0].lineIds[0]).toMatchObject({ accountId: "acc_wages", debit: 125000 });
  });

  it("Scenario 4: with only COGS 5100 (even one named Salary Expense) payroll is refused, never posted to 5100", async () => {
    payrollDoc("s4");
    withAccounts([COGS, { _id: "acc_old_fallback", code: "5100", name: "Salary Expense", account_type: "expense" }, PAYABLE]);
    const res = await approve("s4");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Payroll accounting failed");
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
  });

  it("Scenario 4b: two matching Salary Expense accounts are refused as ambiguous", async () => {
    payrollDoc("s4b");
    withAccounts([
      { _id: "a1", code: "5200", name: "Salary Expense", account_type: "expense" },
      { _id: "a2", code: "5210", name: "Salary Expense - Admin", account_type: "expense" },
      PAYABLE,
    ]);
    const res = await approve("s4b");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("more than one Salary Expense account matches");
    expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
  });

  // QA-03 (2026-11-15): "Scenario 5 & 6" was removed. It ran no application code (P&L arithmetic on typed numbers),
  // so it could not fail. The real guarantee that 5100 is never payroll Salary Expense is Scenario 4 above (route,
  // mocked) and tests/hr/payrollSalaryExpenseAccount.testdb.test.ts (route, DB).
});

