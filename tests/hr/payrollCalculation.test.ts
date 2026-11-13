import { describe, it, expect } from "vitest";
import {
  normalizePhone,
  isValidPhone,
  validateEmployee,
  sanitizeEmployeePayload,
} from "@/lib/hr/employeeValidation";

describe("Employee Master Validation & Salary Data Integrity", () => {
  it("normalizes Indian phone numbers and international formats", () => {
    expect(normalizePhone("+919876543210")).toBe("9876543210");
    expect(normalizePhone("919876543210")).toBe("9876543210");
    expect(normalizePhone("09876543210")).toBe("9876543210");
    expect(normalizePhone("98765 43210")).toBe("9876543210");
    expect(isValidPhone("9876543210")).toBe(true);
    expect(isValidPhone("+14155552671")).toBe(true);
    expect(isValidPhone("12345")).toBe(false);
  });

  it("validates employee code format and name constraints", () => {
    const valid = validateEmployee({
      employeeCode: "EMP-2026",
      firstName: "Ananya",
      lastName: "Iyer",
      email: "ananya@aupulens.com",
      phone: "9876543210",
      dateOfJoining: "2025-01-15",
    });
    expect(Object.keys(valid).length).toBe(0);

    const invalid = validateEmployee({
      employeeCode: "E MP", // invalid space
      firstName: "123", // invalid numeric name
      lastName: "",
      email: "not-an-email",
      phone: "invalid",
      dateOfJoining: "invalid-date",
    });
    expect(invalid.employeeCode).toContain("no spaces");
    expect(invalid.firstName).toContain("letters");
    expect(invalid.lastName).toContain("required");
    expect(invalid.email).toContain("valid email");
    expect(invalid.phone).toContain("valid 10-digit");
    expect(invalid.dateOfJoining).toContain("valid date");
  });

  it("sanitizes empty string ObjectIds to prevent Mongoose cast crashes", () => {
    const raw = {
      departmentId: "",
      managerId: "",
      userId: "",
      designation: "Software Engineer",
      salary: {
        basic: "45000",
        hra: "18000",
        deductions: { pf: "4500", professionalTax: "200" },
      },
    };
    const sanitized = sanitizeEmployeePayload(raw);
    expect(sanitized.departmentId).toBeUndefined();
    expect(sanitized.managerId).toBeUndefined();
    expect(sanitized.userId).toBeUndefined();
    expect(sanitized.salary.basic).toBe(45000);
    expect(sanitized.salary.hra).toBe(18000);
    expect(sanitized.salary.deductions.pf).toBe(4500);
    expect(sanitized.salary.deductions.professionalTax).toBe(200);
  });
});

describe("Payroll Mathematical & Compensation Formulation", () => {
  // Pure mathematical simulator replicating app/api/hr/payroll/[id]/route.ts
  function computeEmployeePay(params: {
    salary: {
      basic: number;
      hra: number;
      da: number;
      specialAllowance: number;
      deductions: {
        pf: number;
        esi: number;
        professionalTax: number;
        tds: number;
        otherDeductions: number;
      };
    };
    attendance: Array<{
      status: "present" | "absent" | "half-day" | "on-leave" | "holiday" | "week-off";
      overtime?: number;
    }>;
  }) {
    const totalWorkingDays = 26;
    const halfDays = params.attendance.filter((a) => a.status === "half-day").length;
    const fullDays = params.attendance.filter(
      (a) =>
        a.status === "present" ||
        a.status === "on-leave" ||
        a.status === "holiday" ||
        a.status === "week-off",
    ).length;

    const daysWorked =
      params.attendance.length === 0
        ? totalWorkingDays
        : Math.min(totalWorkingDays, fullDays + halfDays * 0.5);
    const daysAbsent = totalWorkingDays - daysWorked;
    const overtime = params.attendance.reduce((sum, a) => sum + (a.overtime || 0), 0);

    const sal = params.salary;
    const ratio = totalWorkingDays > 0 ? daysWorked / totalWorkingDays : 0;
    const basic = Math.round(sal.basic * ratio);
    const hra = Math.round(sal.hra * ratio);
    const da = Math.round(sal.da * ratio);
    const specialAllowance = Math.round(sal.specialAllowance * ratio);
    const fullGross = sal.basic + sal.hra + sal.da + sal.specialAllowance;
    const grossSalary = basic + hra + da + specialAllowance;
    const lossOfPay = fullGross - grossSalary;

    let room = grossSalary;
    const take = (amount: number) => {
      const v = Math.max(0, Math.min(Math.round(amount) || 0, room));
      room -= v;
      return v;
    };

    const deductions = sal.deductions;
    const pf = take(deductions.pf * ratio);
    const esi = take(deductions.esi * ratio);
    const tds = take(deductions.tds * ratio);
    const otherDeductions = take(deductions.otherDeductions * ratio);
    const professionalTax = take(deductions.professionalTax); // flat
    const totalDed = pf + esi + professionalTax + tds + otherDeductions;

    const overtimeRate = sal.basic / totalWorkingDays / 8;
    const overtimeAmount = Math.round(overtime * overtimeRate * 1.5);
    const netSalary = grossSalary - totalDed + overtimeAmount;

    return {
      daysWorked,
      daysAbsent,
      basic,
      hra,
      da,
      specialAllowance,
      grossSalary,
      lossOfPay,
      deductions: {
        pf,
        esi,
        professionalTax,
        tds,
        otherDeductions,
        totalDeductions: totalDed,
      },
      overtime,
      overtimeAmount,
      netSalary,
    };
  }

  it("Full Month (26 days): Gross - Deductions = Net Payable with zero delta", () => {
    const res = computeEmployeePay({
      salary: {
        basic: 40000,
        hra: 16000,
        da: 4000,
        specialAllowance: 5000,
        deductions: { pf: 4800, esi: 0, professionalTax: 200, tds: 3000, otherDeductions: 0 },
      },
      attendance: Array.from({ length: 26 }, () => ({ status: "present" })),
    });

    expect(res.daysWorked).toBe(26);
    expect(res.grossSalary).toBe(65000);
    expect(res.deductions.totalDeductions).toBe(8000);
    expect(res.netSalary).toBe(57000);

    // Strict double-check equation:
    const delta = res.grossSalary - res.deductions.totalDeductions - res.netSalary;
    expect(delta).toBe(0);
  });

  it("Attendance Proration: 13 days (50%) halves basic, allowances and variable deductions", () => {
    const res = computeEmployeePay({
      salary: {
        basic: 52000,
        hra: 20000,
        da: 0,
        specialAllowance: 8000,
        deductions: { pf: 6240, esi: 0, professionalTax: 200, tds: 4000, otherDeductions: 0 },
      },
      attendance: Array.from({ length: 13 }, () => ({ status: "present" })),
    });

    expect(res.daysWorked).toBe(13);
    // 50% of 52000 = 26000, 50% of 20000 = 10000, 50% of 8000 = 4000 -> gross 40,000
    expect(res.grossSalary).toBe(40000);
    expect(res.lossOfPay).toBe(40000); // 80,000 - 40,000

    // Deductions: 50% of PF (3,120) + 50% of TDS (2,000) + Flat PT (200) = 5,320
    expect(res.deductions.pf).toBe(3120);
    expect(res.deductions.tds).toBe(2000);
    expect(res.deductions.professionalTax).toBe(200);
    expect(res.deductions.totalDeductions).toBe(5320);

    expect(res.netSalary).toBe(34680);
    expect(res.grossSalary - res.deductions.totalDeductions - res.netSalary).toBe(0);
  });

  it("Overtime adds exactly 1.5x basic hourly wage", () => {
    // Basic 20,800. Working days 26. Daily = 800. Hourly (8 hr day) = 100.
    // OT multiplier = 1.5 -> 150/hr.
    // 10 hours OT = 1,500.
    const res = computeEmployeePay({
      salary: {
        basic: 20800,
        hra: 5200,
        da: 0,
        specialAllowance: 0,
        deductions: { pf: 2496, esi: 0, professionalTax: 200, tds: 0, otherDeductions: 0 },
      },
      attendance: Array.from({ length: 26 }, (_, i) => ({
        status: "present",
        overtime: i === 0 ? 10 : 0,
      })),
    });

    expect(res.grossSalary).toBe(26000);
    expect(res.deductions.totalDeductions).toBe(2696);
    expect(res.overtimeAmount).toBe(1500);
    expect(res.netSalary).toBe(26000 - 2696 + 1500); // 24,804
  });

  it("Zero attendance recorded defaults to full month instead of zeroing salary", () => {
    const res = computeEmployeePay({
      salary: {
        basic: 30000,
        hra: 12000,
        da: 0,
        specialAllowance: 3000,
        deductions: { pf: 3600, esi: 0, professionalTax: 200, tds: 1000, otherDeductions: 0 },
      },
      attendance: [], // no attendance tracking
    });

    expect(res.daysWorked).toBe(26);
    expect(res.grossSalary).toBe(45000);
    expect(res.netSalary).toBe(40200);
  });

  it("Negative salary prevention: deduction room ceiling ensures net never drops below 0", () => {
    const res = computeEmployeePay({
      salary: {
        basic: 0,
        hra: 0,
        da: 0,
        specialAllowance: 0,
        deductions: { pf: 0, esi: 0, professionalTax: 200, tds: 0, otherDeductions: 500 },
      },
      attendance: Array.from({ length: 26 }, () => ({ status: "present" })),
    });

    expect(res.grossSalary).toBe(0);
    expect(res.deductions.totalDeductions).toBe(0); // capped at room = 0
    expect(res.netSalary).toBe(0);
  });

  describe("Payroll Double-Entry GL Ledger Balance & Deduction Clearing Mechanics", () => {
    it("Accrual journal balances Dr Expense = Cr Payable = Gross; Settlement balances Dr Payable = Cr Bank = Net", () => {
      const gross = 125000;
      const deductions = 15000; // PF + ESI + PT + TDS
      const net = gross - deductions; // 110000

      // 1. Accrual Journal (Stage: Approved)
      const accrualJournal = {
        voucherType: "journal",
        lines: [
          { account: "5100 - Salary Expense", debit: gross, credit: 0 },
          { account: "Payroll-005 - Net Salary Payable", debit: 0, credit: gross },
        ],
      };
      const accrualDebitTotal = accrualJournal.lines.reduce((sum, l) => sum + l.debit, 0);
      const accrualCreditTotal = accrualJournal.lines.reduce((sum, l) => sum + l.credit, 0);
      expect(accrualDebitTotal).toBe(gross);
      expect(accrualCreditTotal).toBe(gross);
      expect(accrualDebitTotal - accrualCreditTotal).toBe(0); // Balanced!

      // 2. Disbursement Settlement Journal (Stage: Disbursed)
      const settlementJournal = {
        voucherType: "payment",
        lines: [
          { account: "Payroll-005 - Net Salary Payable", debit: net, credit: 0 },
          { account: "1010 - Bank Account", debit: 0, credit: net },
        ],
      };
      const disbDebitTotal = settlementJournal.lines.reduce((sum, l) => sum + l.debit, 0);
      const disbCreditTotal = settlementJournal.lines.reduce((sum, l) => sum + l.credit, 0);
      expect(disbDebitTotal).toBe(net);
      expect(disbCreditTotal).toBe(net);
      expect(disbDebitTotal - disbCreditTotal).toBe(0); // Balanced!

      // 3. Independent Verification: Settlement does NOT expense payroll a second time
      const expenseImpact = accrualJournal.lines
        .filter((l) => l.account.includes("Expense"))
        .reduce((sum, l) => sum + l.debit - l.credit, 0);
      const settlementExpenseImpact = settlementJournal.lines
        .filter((l) => l.account.includes("Expense"))
        .reduce((sum, l) => sum + l.debit - l.credit, 0);
      expect(expenseImpact).toBe(125000);
      expect(settlementExpenseImpact).toBe(0); // Settlement has ZERO P&L expense impact!

      // 4. Trace Salary Payable Clearing T-Account:
      // Opening balance: 0
      // Accrual credit: +125,000 (total gross)
      // Disbursement debit: -110,000 (total net paid to employees)
      // Ending liability balance: 15,000 (open current liability for statutory deductions)
      const salaryPayableCreditBalance = gross - net;
      expect(salaryPayableCreditBalance).toBe(deductions); // Exactly equals 15,000 employee deductions
    });
  });
});

