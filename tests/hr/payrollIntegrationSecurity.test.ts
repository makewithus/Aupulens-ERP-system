import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoisted mocks for auth, models, and accounting
const {
  mockAuth,
  mockPayrollFind,
  mockPayrollFindOne,
  mockPayrollFindOneAndDelete,
  mockEmployeeFind,
  mockEmployeeFindOne,
  mockAttendanceFind,
  mockAttendanceUpdateMany,
  mockAccountFindOne,
  mockAccountCreate,
  mockJournalEntryFindOneAndUpdate,
  mockCreatePostedJournalEntry,
  mockMarkJournalsPosted,
  mockAssertTransactionNotLocked,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPayrollFind: vi.fn(),
  mockPayrollFindOne: vi.fn(),
  mockPayrollFindOneAndDelete: vi.fn(),
  mockEmployeeFind: vi.fn(),
  mockEmployeeFindOne: vi.fn(),
  mockAttendanceFind: vi.fn(),
  mockAttendanceUpdateMany: vi.fn(),
  mockAccountFindOne: vi.fn(),
  mockAccountCreate: vi.fn(),
  mockJournalEntryFindOneAndUpdate: vi.fn(),
  mockCreatePostedJournalEntry: vi.fn(),
  mockMarkJournalsPosted: vi.fn(),
  mockAssertTransactionNotLocked: vi.fn(),
}));

vi.mock("@/lib/platform/featureFlags", async (orig) => ({ ...(await orig<object>()), isKernelModuleEnabled: async () => false })); // no database here
vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(true) }));
// EVT-02..07: the business_events outbox write is covered by tests/events/moduleEvents.testdb.test.ts.
vi.mock("@/lib/events/outbox", () => ({ enqueueModuleEvent: vi.fn(), toMinor: (r: unknown) => Math.round((Number(r) || 0) * 100) }));

class MockPayrollDoc {
  [key: string]: any;
  constructor(data: any) {
    Object.assign(this, data);
    this._id = data._id || "pr_" + Math.random().toString(36).substring(2, 9);
    this.status = data.status || "draft";
    this.save = vi.fn().mockResolvedValue(this);
    this.set = vi.fn().mockImplementation((k: string, v: any) => {
      this[k] = v;
    });
    this.markModified = vi.fn();
  }
}

vi.mock("@/models/hr/Payroll", () => {
  const Model: any = function (data: any) {
    return new MockPayrollDoc(data);
  };
  Model.find = mockPayrollFind;
  Model.findOne = mockPayrollFindOne;
  Model.findOneAndUpdate = vi.fn().mockImplementation(async (f: any, u: any) => {
    // Keep sequential mock transition checks working when doc was returned from mockPayrollFindOne
    return new MockPayrollDoc({ _id: f?._id || "pr_100", ...(u?.$set || {}) });
  });
  Model.updateOne = vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
  Model.findOneAndDelete = mockPayrollFindOneAndDelete;
  return { default: Model };
});

vi.mock("@/models/hr/Employee", () => ({
  default: {
    find: mockEmployeeFind,
    findOne: mockEmployeeFindOne,
  },
}));

vi.mock("@/models/hr/Attendance", () => ({
  default: {
    find: mockAttendanceFind,
    updateMany: mockAttendanceUpdateMany,
  },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    findOne: mockAccountFindOne,
    create: mockAccountCreate,
    // Acc-5100: the Salary Expense account is chosen from all name matches (legacy chart: 5200).
    find: ({ name }: any) => ({
      lean: async () => [{ _id: "acc_exp_5200", code: "5200", name: "Salary Expense", account_type: "expense" }].filter((a) => name?.$regex?.test(a.name)),
    }),
  },
}));

// ACC-08: payroll asks for account roles (no account is created): the same accounts the Account mocks gave by name.
vi.mock("@/lib/accounting/accountRoles", async () => (await import("../setup/mockAccountRoles")).mockAccountRoles({
  salary_expense: { _id: "acc_exp_5200", code: "5200", name: "Salary Expense" },
  salary_payable: { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" },
  bank: { _id: "acc_bank_1010", code: "1010", name: "Bank Account" },
}));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    findOneAndUpdate: mockJournalEntryFindOneAndUpdate,
  },
}));

vi.mock("@/lib/accounting/posting", () => ({
  createPostedJournalEntry: mockCreatePostedJournalEntry,
  markJournalsPosted: mockMarkJournalsPosted,
  PostingRuleError: class PostingRuleError extends Error {},
}));

vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: mockAssertTransactionNotLocked,
  TransactionLockError: class TransactionLockError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "TransactionLockError";
    }
  },
}));

// Import route handlers
import { GET as getPayrolls, POST as createPayroll } from "@/app/api/hr/payroll/route";
import {
  GET as getPayrollById,
  PATCH as updatePayroll,
  DELETE as deletePayroll,
} from "@/app/api/hr/payroll/[id]/route";

function makeReq(url: string, opts: { method?: string; body?: any } = {}) {
  const req = new Request(url, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }) as any;
  req.nextUrl = new URL(url);
  return req;
}

const mockSession = (tenantId = "tenant-qa-1", role = "hr", userId = "user_hr_1") => ({
  user: { id: userId, email: "hr@company.com", role, tenantId },
});

describe("Module 9: Payroll & Compensation Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── 1. Tenant Isolation & Authentication ──────────────────────────────────────
  describe("Tenant Isolation & Authentication Gates", () => {
    it("GET /api/hr/payroll returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const res = await getPayrolls(makeReq("http://localhost/api/hr/payroll"));
      expect(res.status).toBe(401);
    });

    it("POST /api/hr/payroll returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const res = await createPayroll(
        makeReq("http://localhost/api/hr/payroll", {
          method: "POST",
          body: { month: 11, year: 2026 },
        }),
      );
      expect(res.status).toBe(401);
    });

    it("PATCH /api/hr/payroll/[id] returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_123", {
          method: "PATCH",
          body: { status: "attendance_locked" },
        }),
        { params: Promise.resolve({ id: "pr_123" }) },
      );
      expect(res.status).toBe(401);
    });

    it("DELETE /api/hr/payroll/[id] returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const res = await deletePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_123", { method: "DELETE" }),
        { params: Promise.resolve({ id: "pr_123" }) },
      );
      expect(res.status).toBe(401);
    });

    it("GET /api/hr/payroll/[id] returns 404 for payroll in a foreign tenant", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-alpha"));
      mockPayrollFindOne.mockReturnValueOnce({
        populate: () => ({
          populate: () => ({
            populate: () => ({
              populate: () => ({
                lean: vi.fn().mockResolvedValue(null),
              }),
            }),
          }),
        }),
      });

      const res = await getPayrollById(
        makeReq("http://localhost/api/hr/payroll/pr_foreign"),
        { params: Promise.resolve({ id: "pr_foreign" }) },
      );
      expect(res.status).toBe(404);
      expect(mockPayrollFindOne).toHaveBeenCalledWith(
        expect.objectContaining({ _id: "pr_foreign", tenantId: "tenant-alpha" }),
      );
    });
  });

  // ── 2. Draft Creation & Employee Master Association ─────────────────────────
  describe("Payroll Draft Creation & Employee Salary Loading", () => {
    it("POST /api/hr/payroll rejects request missing month or year with 400", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const res = await createPayroll(
        makeReq("http://localhost/api/hr/payroll", {
          method: "POST",
          body: { month: 11 }, // missing year
        }),
      );
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Payroll period (month and year) is required");
    });

    it("POST /api/hr/payroll rejects duplicate payroll for same period with 409", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      mockPayrollFindOne.mockResolvedValueOnce({ _id: "pr_existing" });

      const res = await createPayroll(
        makeReq("http://localhost/api/hr/payroll", {
          method: "POST",
          body: { month: 11, year: 2026 },
        }),
      );
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toContain("already exists");
    });

    it("POST /api/hr/payroll creates draft for active employees and caps deductions so net never goes negative", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      mockPayrollFindOne.mockResolvedValueOnce(null); // no duplicate

      // Employee 1: Standard salary
      // Basic 50,000 + HRA 20,000 = Gross 70,000
      // PF 6,000 + PT 200 + TDS 5,000 = Ded 11,200. Net = 58,800
      // Employee 2: Zero gross salary (intern) with flat PT 200
      // Room = 0, Ded capped at 0. Net = 0 (never negative!)
      const activeEmployees = [
        {
          _id: "emp_1",
          employeeCode: "E001",
          firstName: "Aarav",
          lastName: "Patel",
          lifecycleStatus: "active",
          salary: {
            basic: 50000,
            hra: 20000,
            da: 0,
            specialAllowance: 0,
            grossSalary: 70000,
            deductions: { pf: 6000, esi: 0, professionalTax: 200, tds: 5000, otherDeductions: 0 },
            netSalary: 58800,
          },
        },
        {
          _id: "emp_2",
          employeeCode: "E002",
          firstName: "Isha",
          lastName: "Verma",
          lifecycleStatus: "active",
          salary: {
            basic: 0,
            hra: 0,
            da: 0,
            specialAllowance: 0,
            grossSalary: 0,
            deductions: { pf: 0, esi: 0, professionalTax: 200, tds: 0, otherDeductions: 0 },
            netSalary: 0,
          },
        },
      ];

      mockEmployeeFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(activeEmployees),
      });

      const res = await createPayroll(
        makeReq("http://localhost/api/hr/payroll", {
          method: "POST",
          body: { month: 11, year: 2026 },
        }),
      );

      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.employeesIncluded).toBe(2);

      const pr = data.payroll;
      expect(pr.totals.totalGross).toBe(70000);
      expect(pr.totals.totalDeductions).toBe(11200);
      expect(pr.totals.totalNet).toBe(58800);
      expect(pr.lineItems[0].netSalary).toBe(58800);
      expect(pr.lineItems[1].netSalary).toBe(0); // non-negative!
    });
  });

  // ── 3. Payroll Stage Transitions & Attendance Integration ─────────────────────
  describe("Payroll Lifecycle State Machine", () => {
    it("PATCH /api/hr/payroll/[id] rejects illegal state transition (draft -> approved)", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "draft",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "approved" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toBe("Cannot transition from draft to approved");
    });

    it("Stage 1: draft -> attendance_locked locks attendance records for the period", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "draft",
        payrollPeriod: {
          startDate: new Date("2026-11-01"),
          endDate: new Date("2026-11-30"),
        },
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);
      mockAttendanceUpdateMany.mockResolvedValueOnce({ modifiedCount: 45 });

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "attendance_locked" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("attendance_locked");
      expect(doc.attendanceLockedAt).toBeDefined();
      expect(mockAttendanceUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-qa-1",
          isLocked: false,
        }),
        expect.objectContaining({
          $set: expect.objectContaining({ isLocked: true }),
        }),
      );
    });

    it("Stage 2: attendance_locked -> computed calculates 26-day proration, overtime and paid days", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "attendance_locked",
        payrollPeriod: {
          startDate: new Date("2026-11-01"),
          endDate: new Date("2026-11-30"),
        },
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      // Employee with Basic 26,000 (1,000/day for 26 days). Hourly rate = 1,000 / 8 = 125/hr.
      const employees = [
        {
          _id: "emp_1",
          employeeCode: "E001",
          firstName: "Meera",
          lastName: "Shah",
          salary: {
            basic: 26000,
            hra: 0,
            da: 0,
            specialAllowance: 0,
            grossSalary: 26000,
            deductions: { pf: 2600, esi: 0, professionalTax: 200, tds: 0, otherDeductions: 0 },
            netSalary: 23200,
          },
        },
      ];
      mockEmployeeFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(employees),
      });

      // Attendance records:
      // 10 present days + 2 holiday days + 1 half-day = 12.5 paid days.
      // Plus 4 hours overtime on day 1.
      const attendances = [
        ...Array.from({ length: 10 }, (_, i) => ({
          employeeId: "emp_1",
          status: "present",
          overtime: i === 0 ? 4 : 0,
        })),
        { employeeId: "emp_1", status: "holiday", overtime: 0 },
        { employeeId: "emp_1", status: "holiday", overtime: 0 },
        { employeeId: "emp_1", status: "half-day", overtime: 0 },
      ];
      mockAttendanceFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(attendances),
      });

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "computed" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("computed");

      // Verify mathematical computation:
      // Paid days = 10 + 2 + 0.5 = 12.5 days.
      // Ratio = 12.5 / 26 = 0.480769
      // Basic = round(26,000 * 12.5 / 26) = 12,500.
      // Gross = 12,500.
      // PF = round(2600 * 12.5 / 26) = 1,250.
      // PT = 200 (flat). Total Ded = 1,450.
      // Overtime: rate = 26,000 / 26 / 8 = 125/hr. 4 hrs * 125 * 1.5 = 750.
      // Net = 12,500 - 1,450 + 750 = 11,800.
      const item = doc.lineItems[0];
      expect(item.daysWorked).toBe(12.5);
      expect(item.grossSalary).toBe(12500);
      expect(item.deductions.pf).toBe(1250);
      expect(item.deductions.professionalTax).toBe(200);
      expect(item.deductions.totalDeductions).toBe(1450);
      expect(item.overtimeAmount).toBe(750);
      expect(item.netSalary).toBe(11800);
      expect(doc.totals.totalGross).toBe(12500);
      expect(doc.totals.totalDeductions).toBe(1450);
      expect(doc.totals.totalNet).toBe(11800);
    });

    it("Stage 3: computed -> reviewed updates review timestamp and reviewer", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1", "hr", "user_hr_2"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "computed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "reviewed" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("reviewed");
      expect(doc.reviewedAt).toBeDefined();
      expect(doc.reviewedBy).toBe("user_hr_2");
    });
  });

  // ── 4. Approval, Disbursement & Double-Entry Accounting ───────────────────────
  describe("Payroll Approval, Disbursement & GL Posting", () => {
    it("Stage 4: reviewed -> approved creates Dr Salary Expense (5200) / Cr Salary Payable (Payroll-005) journal", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1", "admin", "user_approver_1"));
      mockAssertTransactionNotLocked.mockResolvedValue(undefined); // not locked

      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        payrollCode: "PR-2026-11-TEST01",
        status: "reviewed",
        totals: {
          totalGross: 125000,
          totalDeductions: 15000,
          totalNet: 110000,
        },
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      // Account finders
      mockAccountFindOne.mockImplementation(({ name }: any) => {
        if (/salary.*expense/i.test(name?.$regex?.source || "")) {
          return { _id: "acc_exp_5100", code: "5100", name: "Salary Expense" };
        }
        if (/salary.*payable/i.test(name?.$regex?.source || "")) {
          return { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" };
        }
        return null;
      });

      mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_payroll_accrual_1" });

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "approved" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("approved");
      expect(doc.approvedAt).toBeDefined();
      expect(doc.salaryExpenseJournalId).toBe("je_payroll_accrual_1");

      // Verify journal payload
      expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-qa-1",
          voucherType: "journal",
          header: expect.objectContaining({
            name: "JE-PAYROLL-PR-2026-11-TEST01",
            journalType: "general",
          }),
          lineIds: [
            expect.objectContaining({
              accountId: "acc_exp_5200",
              debit: 125000,
              credit: 0,
            }),
            expect.objectContaining({
              accountId: "acc_pay_p005",
              debit: 0,
              credit: 125000,
            }),
          ],
          totals: expect.objectContaining({
            amountTotal: 125000,
          }),
        }),
        null, // EVT-06: no transaction on the mocked (standalone) connection
      );
    });

    it("Stage 5: approved -> disbursed creates Dr Salary Payable (Payroll-005) / Cr Bank (1010) journal", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1", "admin", "user_disburser_1"));
      mockAssertTransactionNotLocked.mockResolvedValue(undefined);

      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        payrollCode: "PR-2026-11-TEST01",
        status: "approved",
        totals: {
          totalGross: 125000,
          totalDeductions: 15000,
          totalNet: 110000,
        },
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      mockAccountFindOne.mockImplementation((query: any) => {
        if (query.name && /salary.*payable/i.test(query.name.$regex?.source || "")) {
          return { _id: "acc_pay_p005", code: "Payroll-005", name: "Salary Payable" };
        }
        if (query.account_type === "asset_cash") {
          return { _id: "acc_bank_1010", code: "1010", name: "Bank Account" };
        }
        return null;
      });

      mockCreatePostedJournalEntry.mockResolvedValueOnce({ _id: "je_disb_payment_1" });

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "disbursed", disbursementRef: "NEFT-20261113-998811" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("disbursed");
      expect(doc.disbursedAt).toBeDefined();
      expect(doc.disbursementRef).toBe("NEFT-20261113-998811");
      expect(doc.disbursementJournalId).toBe("je_disb_payment_1");

      // Verify settlement journal:
      expect(mockCreatePostedJournalEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-qa-1",
          voucherType: "payment",
          header: expect.objectContaining({
            name: "JE-DISB-PR-2026-11-TEST01",
            journalType: "bank",
          }),
          lineIds: [
            expect.objectContaining({
              accountId: "acc_pay_p005",
              debit: 110000,
              credit: 0,
            }),
            expect.objectContaining({
              accountId: "acc_bank_1010",
              debit: 0,
              credit: 110000,
            }),
          ],
          totals: expect.objectContaining({
            amountTotal: 110000,
          }),
        }),
        null, // EVT-06: no transaction on the mocked (standalone) connection
      );
    });

    it("Stage 6: disbursed -> posted_to_gl marks both accrual and disbursement journals as POSTED", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "disbursed",
        salaryExpenseJournalId: "je_payroll_accrual_1",
        disbursementJournalId: "je_disb_payment_1",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "posted_to_gl" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      expect(doc.status).toBe("posted_to_gl");
      // ACC-05: both journals are posted through the shared posting path (guard, status and voucherStatus)
      expect(mockMarkJournalsPosted).toHaveBeenCalledTimes(1);
      expect(mockMarkJournalsPosted).toHaveBeenCalledWith("tenant-qa-1", ["je_payroll_accrual_1", "je_disb_payment_1"], null);
      expect(mockJournalEntryFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("duplicate journal prevention: approved cannot be approved again, disbursed cannot be disbursed again", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const approvedDoc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "approved",
      });
      mockPayrollFindOne.mockResolvedValueOnce(approvedDoc);

      // Attempting to send approved when already approved is a same-state no-op that does NOT re-trigger journal creation
      const res1 = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "approved" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );
      expect(res1.status).toBe(200);
      expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();

      // Attempting to transition backward or to invalid status from disbursed is blocked
      const disbursedDoc = new MockPayrollDoc({
        _id: "pr_200",
        tenantId: "tenant-qa-1",
        status: "disbursed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(disbursedDoc);
      const res2 = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_200", {
          method: "PATCH",
          body: { status: "approved" },
        }),
        { params: Promise.resolve({ id: "pr_200" }) },
      );
      expect(res2.status).toBe(400);
      expect((await res2.json()).error).toBe("Cannot transition from disbursed to approved");
    });

    it("journal protection: approved and disbursed payrolls cannot transition to cancelled", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "approved",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "cancelled" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Cannot transition from approved to cancelled");
    });
  });

  // ── 5. Rejection & Cancellation Workflows ─────────────────────────────────────
  describe("Payroll Rejection and Cancellation Flows", () => {
    it("reviewed -> rejected transitions back to rejected and then rejected -> draft", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "reviewed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const rejectRes = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "rejected" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );
      expect(rejectRes.status).toBe(200);
      expect(doc.status).toBe("rejected");

      // Now reset to draft
      mockPayrollFindOne.mockResolvedValueOnce(doc);
      const draftRes = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "draft" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );
      expect(draftRes.status).toBe(200);
      expect(doc.status).toBe("draft");
    });

    it("computed -> cancelled marks payroll cancelled and blocks further transitions", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "computed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const cancelRes = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "cancelled" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );
      expect(cancelRes.status).toBe(200);
      expect(doc.status).toBe("cancelled");

      // Attempting to move from cancelled -> draft or approved returns 400
      mockPayrollFindOne.mockResolvedValueOnce(doc);
      const invalidRes = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "draft" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );
      expect(invalidRes.status).toBe(400);
    });
  });

  // ── 6. Period-Lock Enforcement (C-20) ─────────────────────────────────────────
  describe("Accounting Period Lock Enforcement", () => {
    it("approval in locked Accountant period returns 403 Forbidden without modifying payroll", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const { TransactionLockError } = await import("@/lib/accounting/transactionLock");
      mockAssertTransactionNotLocked.mockRejectedValueOnce(
        new TransactionLockError("Accountant transactions are locked up to 2026-11-30."),
      );

      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "reviewed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "approved" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toContain("Accountant transactions are locked");
      expect(doc.status).toBe("reviewed"); // not mutated!
      expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
    });

    it("disbursement in locked Accountant period returns 403 Forbidden without modifying payroll", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const { TransactionLockError } = await import("@/lib/accounting/transactionLock");
      mockAssertTransactionNotLocked.mockRejectedValueOnce(
        new TransactionLockError("Accountant transactions are locked up to 2026-11-30."),
      );

      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "approved",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await updatePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", {
          method: "PATCH",
          body: { status: "disbursed" },
        }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toContain("Accountant transactions are locked");
      expect(doc.status).toBe("approved"); // not mutated!
      expect(mockCreatePostedJournalEntry).not.toHaveBeenCalled();
    });
  });

  // ── 7. Deletion & Immutability Rules ──────────────────────────────────────────
  describe("Payroll Deletion Restrictions", () => {
    it("DELETE /api/hr/payroll/[id] rejects deletion of approved payroll with 400", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "approved",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await deletePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", { method: "DELETE" }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toBe("Only draft, cancelled, or rejected payrolls can be deleted");
      expect(mockPayrollFindOneAndDelete).not.toHaveBeenCalled();
    });

    it("DELETE /api/hr/payroll/[id] rejects deletion of disbursed payroll with 400", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "disbursed",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);

      const res = await deletePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", { method: "DELETE" }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(400);
      expect(mockPayrollFindOneAndDelete).not.toHaveBeenCalled();
    });

    it("DELETE /api/hr/payroll/[id] allows deletion of draft payroll", async () => {
      mockAuth.mockResolvedValue(mockSession("tenant-qa-1"));
      const doc = new MockPayrollDoc({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
        status: "draft",
      });
      mockPayrollFindOne.mockResolvedValueOnce(doc);
      mockPayrollFindOneAndDelete.mockResolvedValueOnce({ _id: "pr_100" });

      const res = await deletePayroll(
        makeReq("http://localhost/api/hr/payroll/pr_100", { method: "DELETE" }),
        { params: Promise.resolve({ id: "pr_100" }) },
      );

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(mockPayrollFindOneAndDelete).toHaveBeenCalledWith({
        _id: "pr_100",
        tenantId: "tenant-qa-1",
      });
    });
  });
});
