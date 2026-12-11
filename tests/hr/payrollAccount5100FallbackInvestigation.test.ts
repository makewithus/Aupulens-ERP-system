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
  mockGetRoleAccounts,
} = vi.hoisted(() => ({
  mockGetRoleAccounts: vi.fn(),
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
// EVT-02..07: the business_events outbox write is covered by tests/events/moduleEvents.testdb.test.ts.
vi.mock("@/lib/events/outbox", () => ({ enqueueModuleEvent: vi.fn(), toMinor: (r: unknown) => Math.round((Number(r) || 0) * 100) }));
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
    findOneAndUpdate: vi.fn().mockImplementation(async (_f: any, u: any) => ({ _id: "pr_mock_1", ...(u?.$set || {}) })),
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
  },
}));
vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: mockAccountFindOne,
    find: mockAccountFind,
    create: mockAccountCreate,
  },
}));
// ACC-08: payroll asks lib/accounting/accountRoles.ts for its accounts.
vi.mock("@/lib/accounting/accountRoles", () => ({
  getRoleAccounts: mockGetRoleAccounts,
  AccountRoleError: class AccountRoleError extends Error {
    readonly status = 422;
    constructor(readonly code: string, readonly role: string, message: string) {
      super(message);
      this.name = "AccountRoleError";
    }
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

  // Acc-5100 (fixed 2026-11-15), ACC-08 (2026-12-06): the route takes its accounts from the salary_expense and
  // salary_payable roles and never creates one. Which account a role picks (5200 not 5100, the feature chart's
  // "Salaries and Employee Wages", ambiguity) is tested on a real DB in tests/accounting/accountRoles.testdb.test.ts
  // and tests/hr/payrollSalaryExpenseAccount.testdb.test.ts.
  const approve = (id: string) =>
    updatePayroll(makeReq(`http://localhost/api/hr/payroll/${id}`, { body: { status: "approved" } }), { params: Promise.resolve({ id }) });
  const payrollDoc = (id: string) => {
    const doc = new MockPayrollDoc({ _id: id, payrollCode: `PR-${id}`, status: "reviewed", totals: { totalGross: 125000, totalDeductions: 15000, totalNet: 110000 } });
    mockPayrollFindOne.mockResolvedValueOnce(doc);
    return doc;
  };
  const PAYABLE = { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" };
  const roleError = async (message: string, code = "ROLE_NOT_SET", role = "salary_expense") => {
    const { AccountRoleError } = await import("@/lib/accounting/accountRoles");
    return new (AccountRoleError as any)(code, role, message);
  };

  it("Scenario 1: posts Dr salary_expense / Cr salary_payable role accounts; creates no account", async () => {
    payrollDoc("s1");
    mockGetRoleAccounts.mockResolvedValueOnce({ salary_expense: { _id: "acc_standard_5200", code: "5200", name: "Salary Expense" }, salary_payable: PAYABLE });
    mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_scen_1" });
    const res = await approve("s1");
    expect(res.status).toBe(200);
    expect(mockGetRoleAccounts).toHaveBeenCalledWith("tenant-qa-5100", ["salary_expense", "salary_payable"], { session: undefined });
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(expect.objectContaining({
      lineIds: [
        expect.objectContaining({ accountId: "acc_standard_5200", debit: 125000, credit: 0 }),
        expect.objectContaining({ accountId: "acc_pay_p005", debit: 0, credit: 125000 }),
      ],
    }), null); // EVT-06: no transaction on the mocked connection
  });

  it("Scenario 2: a missing role is refused with its clear error; no account is created, nothing posted or saved", async () => {
    const doc = payrollDoc("s2");
    mockGetRoleAccounts.mockRejectedValueOnce(await roleError('no Salary Expense account found (account role "salary_expense" needs an active account of class employee_cost).'));
    const res = await approve("s2");
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("Payroll accounting failed: no Salary Expense account found");
    expect(mockAccountCreate).not.toHaveBeenCalled();
    expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("Scenario 3: an ambiguous role is refused the same way", async () => {
    payrollDoc("s3");
    mockGetRoleAccounts.mockRejectedValueOnce(await roleError("more than one Salary Expense account matches (Salary Expense, Salary Expense - Admin).", "ROLE_AMBIGUOUS"));
    const res = await approve("s3");
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("more than one Salary Expense account matches");
    expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
  });

  // QA-03 (2026-11-15): "Scenario 5 & 6" was removed. It ran no application code (P&L arithmetic on typed numbers),
  // so it could not fail. The real guarantee that 5100 is never payroll Salary Expense is Scenario 4 above (route,
  // mocked) and tests/hr/payrollSalaryExpenseAccount.testdb.test.ts (route, DB).
});

