import mongoose, { type ClientSession } from "mongoose";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Organization from "@/models/admin/Organization";
import Payroll from "@/models/hr/Payroll";
import Payslip from "@/models/hr/Payslip";
import SalaryStructure from "@/models/hr/SalaryStructure";
import { PAYROLL_ACTIVE_STATUS_VALUES, PAYROLL_KERNEL_STATE } from "@/lib/constants/statuses";
import { dateInTimeZone, BUSINESS_TIMEZONE } from "@/lib/accounting/reportDate";
import { postEvent } from "@/lib/accounting/postEvent";
import { resolveDocumentDimensions } from "@/lib/org/dimensions";
import { bankCashFilter } from "@/lib/accounting/bankAccounts";
import { KernelError } from "@/lib/kernel/types";
import Account from "@/models/finance/Account";
import { evaluateSalaryFormula } from "./formulaEvaluator";
import { resolveEffectiveSchemes, type EffectiveSchemeMap } from "./statutorySchemes";

/**
 * HR-04 & HR-05 (Cross-module 09 pp. 2-7): Pure integer-paise payslip engine + kernel payroll run
 * workflow (`draft -> inputs_locked -> computed -> approved -> finalised -> paid`), with strict
 * attendance completeness (`ATTENDANCE_INCOMPLETE`), Code on Wages 50% add-back, TDS s.392,
 * SoD (`403 SOD_VIOLATION`), review console & explain endpoints.
 */

export class PayrollEngineError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PayrollEngineError";
  }
}

export interface PayslipComputeInputEmployee {
  _id: string | mongoose.Types.ObjectId;
  employeeCode?: string;
  firstName?: string;
  lastName?: string;
  partyId?: string | mongoose.Types.ObjectId;
  departmentId?: string | mongoose.Types.ObjectId;
  orgUnitId?: string | mongoose.Types.ObjectId;
  workStateCode?: string;
  dateOfJoining?: Date | string;
  exitDetails?: { lastWorkingDate?: Date | string };
  taxRegime?: "new" | "old";
  ctcAnnualMinor?: number;
  declarations?: {
    hraRentYearlyMinor?: number;
    sec80CMinor?: number;
    sec80DMinor?: number;
    homeLoanInterestMinor?: number;
    otherExemptionsMinor?: number;
  };
  salary?: {
    basic?: number;
    hra?: number;
    da?: number;
    specialAllowance?: number;
    grossSalary?: number;
    deductions?: { pf?: number; esi?: number; professionalTax?: number; tds?: number; otherDeductions?: number };
  };
}

export interface PayslipPeriodInput {
  month: number;
  year: number;
  from: Date;
  to: Date;
}

export interface AttendanceRecordInput {
  date: Date | string;
  status: string;
  leaveType?: string;
  overtime?: number;
  otHours?: number;
}

export interface LeaveRecordInput {
  startDate: Date | string;
  endDate: Date | string;
  leaveType: string;
  status: string;
}

export interface PayslipExtraInputs {
  /** Overrides TDS for fixtures or manual monthly adjustment (integer paise). */
  tdsOverrideMinor?: number;
  ytdTdsMinor?: number;
  ytdTaxableIncomeMinor?: number;
  bonusMinor?: number;
  otherDeductionsMinor?: number;
  reimbursementsMinor?: number;
  advanceRecoveryMinor?: number;
  holidays?: string[];
  weekOffs?: string[];
  leaves?: LeaveRecordInput[];
  variables?: Record<string, number>;
}

export interface ComputedPayslipResult {
  employeeId: string;
  days: { calendar: number; payable: number; lop: number; present: number; leave: number };
  lines: Array<{
    code: string;
    kind: "earning" | "deduction" | "employer_contribution";
    amountMinor: number;
    baseMinor?: number;
    rate?: number;
    formula: string;
    schemeCode?: string;
    accountRole: string;
  }>;
  wagesForPfMinor: number;
  wagesAddBackMinor: number;
  tax: {
    regime: "new" | "old";
    projectedAnnualTaxableMinor: number;
    annualTaxMinor: number;
    tdsThisMonthMinor: number;
    ytdTdsMinor: number;
  };
  grossMinor: number;
  deductionsMinor: number;
  employerMinor: number;
  netMinor: number;
  lopMinor: number;
  overtimeHours: number;
  assumptions: string[];
}

function isoDate(d: Date | string): string {
  return dateInTimeZone(d instanceof Date ? d : new Date(d), BUSINESS_TIMEZONE);
}

function enumeratePeriodDates(from: Date, to: Date): string[] {
  const startIso = isoDate(from);
  const endIso = isoDate(to);
  const dates: string[] = [];
  let cur = new Date(`${startIso}T00:00:00.000Z`);
  const end = new Date(`${endIso}T00:00:00.000Z`);
  while (cur.getTime() <= end.getTime() && dates.length < 35) {
    dates.push(cur.toISOString().slice(0, 10));
    cur = new Date(cur.getTime() + 86_400_000);
  }
  return dates;
}

function dayOfWeekUtc(iso: string): number {
  return new Date(`${iso}T12:00:00.000Z`).getUTCDay(); // 0=Sun, 6=Sat
}

function roundStatutoryMinor(rawPaise: number, roundToRupee?: boolean): number {
  if (!roundToRupee) return Math.round(rawPaise);
  return Math.round(rawPaise / 100) * 100;
}

function computeAnnualSlabTax(taxableMinor: number, slabs: Array<{ upToMinor: number | null; ratePercent: number }>): number {
  if (taxableMinor <= 0) return 0;
  let prev = 0;
  let tax = 0;
  for (const s of slabs) {
    const cap = s.upToMinor ?? Number.MAX_SAFE_INTEGER;
    if (taxableMinor <= prev) break;
    const band = Math.min(taxableMinor, cap) - prev;
    if (band > 0) tax += Math.round((band * s.ratePercent) / 100);
    prev = cap;
  }
  return tax;
}

/**
 * Pure payslip calculation engine (HR-04): all money in integer paise, deterministic, zero DB calls.
 */
export function computePayslip(
  employee: PayslipComputeInputEmployee,
  structure: {
    components: Array<{
      code: string;
      kind: "earning" | "deduction" | "employer_contribution";
      formula: string;
      inWages: boolean;
      taxable: boolean;
      prorate: boolean;
      accountRole: string;
    }>;
  } | null,
  period: PayslipPeriodInput,
  attendance: AttendanceRecordInput[],
  inputs: PayslipExtraInputs = {},
  schemes: EffectiveSchemeMap = {},
  options: { assumePresent?: boolean } = {},
): ComputedPayslipResult {
  const calendarDates = enumeratePeriodDates(period.from, period.to);
  const calendarDays = calendarDates.length || 30;

  const joinIso = employee.dateOfJoining ? isoDate(employee.dateOfJoining) : "1970-01-01";
  const exitIso = employee.exitDetails?.lastWorkingDate ? isoDate(employee.exitDetails.lastWorkingDate) : "9999-12-31";
  const activeDates = calendarDates.filter((d) => d >= joinIso && d <= exitIso);
  const holidaySet = new Set(inputs.holidays ?? []);
  const weekOffSet = new Set(inputs.weekOffs ?? []);

  const attByDate = new Map<string, AttendanceRecordInput>();
  for (const rec of attendance) {
    attByDate.set(isoDate(rec.date), rec);
  }
  const approvedLeaveDates = new Set<string>();
  const approvedUnpaidLeaveDates = new Set<string>();
  for (const lv of inputs.leaves ?? []) {
    if (lv.status !== "approved") continue;
    for (const d of enumeratePeriodDates(new Date(lv.startDate), new Date(lv.endDate))) {
      approvedLeaveDates.add(d);
      if (lv.leaveType === "unpaid") approvedUnpaidLeaveDates.add(d);
    }
  }

  let present = 0;
  let leave = 0;
  let lop = 0;
  const missingDates: string[] = [];
  const assumptions: string[] = [];

  for (const d of calendarDates) {
    if (d < joinIso || d > exitIso) {
      lop += 1;
      continue;
    }
    const rec = attByDate.get(d);
    if (rec) {
      const st = rec.status;
      if (st === "present" || st === "on_duty" || st === "on-duty") {
        present += 1;
      } else if (st === "half_day" || st === "half-day") {
        present += 0.5;
        lop += 0.5;
      } else if (st === "leave" || st === "on-leave" || st === "on_leave") {
        if (rec.leaveType === "unpaid") lop += 1;
        else leave += 1;
      } else if (st === "holiday" || st === "week_off" || st === "week-off") {
        present += 1;
      } else if (st === "absent") {
        lop += 1;
      }
      continue;
    }

    if (approvedLeaveDates.has(d)) {
      if (approvedUnpaidLeaveDates.has(d)) lop += 1;
      else leave += 1;
      continue;
    }

    const dow = dayOfWeekUtc(d);
    const isScheduledOff = holidaySet.has(d) || weekOffSet.has(d) || dow === 0 || dow === 6;
    if (isScheduledOff) {
      present += 1;
      continue;
    }

    missingDates.push(d);
  }

  if (missingDates.length > 0) {
    if (options.assumePresent) {
      present += missingDates.length;
      assumptions.push(`assumePresent: counted ${missingDates.length} unmarked working day(s) as present`);
    } else {
      throw new PayrollEngineError(
        "ATTENDANCE_INCOMPLETE",
        422,
        `Attendance incomplete for employee ${employee.employeeCode || String(employee._id)} on ${missingDates.join(", ")}.`,
        { employeeId: String(employee._id), missingDates },
      );
    }
  }

  // Also ensure active tenure had at least some calendar range
  if (activeDates.length === 0) {
    lop = calendarDays;
  }

  const payable = Math.max(0, calendarDays - lop);
  const ratio = calendarDays > 0 ? payable / calendarDays : 0;

  // Build salary structure components (falling back cleanly to legacy Employee salary block when unassigned)
  const legacySal = employee.salary ?? {};
  type FallbackComponent = {
    code: string;
    kind: "earning" | "deduction" | "employer_contribution";
    formula: string;
    inWages: boolean;
    taxable: boolean;
    prorate: boolean;
    accountRole: string;
  };
  const fallbackRaw: FallbackComponent[] = [
    { code: "BASIC", kind: "earning", formula: String(Math.round((legacySal.basic ?? 0) * 100)), inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
    { code: "HRA", kind: "earning", formula: String(Math.round((legacySal.hra ?? 0) * 100)), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
    { code: "DA", kind: "earning", formula: String(Math.round((legacySal.da ?? 0) * 100)), inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
    { code: "SPECIAL", kind: "earning", formula: String(Math.round((legacySal.specialAllowance ?? 0) * 100)), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
  ];
  const fallbackComponents = fallbackRaw.filter((c) => Number(c.formula) > 0);

  const components = structure?.components?.length ? structure.components : fallbackComponents;
  const baseEnv: Record<string, number> = {
    ctc: employee.ctcAnnualMinor ?? Math.round(((legacySal.basic ?? 0) + (legacySal.hra ?? 0) + (legacySal.da ?? 0) + (legacySal.specialAllowance ?? 0)) * 1200),
    ctcAnnual: employee.ctcAnnualMinor ?? 0,
    days: payable,
    calendarDays,
    payableDays: payable,
    lopDays: lop,
    basic: Math.round((legacySal.basic ?? 0) * 100),
    hra: Math.round((legacySal.hra ?? 0) * 100),
    da: Math.round((legacySal.da ?? 0) * 100),
    special: Math.round((legacySal.specialAllowance ?? 0) * 100),
    ...(inputs.variables ?? {}),
  };

  const lines: ComputedPayslipResult["lines"] = [];
  let fullGrossMinor = 0;
  let grossMinor = 0;
  let inWagesMinor = 0;
  let taxableMonthlyEarningsMinor = 0;

  for (const comp of components) {
    if (comp.kind !== "earning") continue;
    const fullAmountMinor = evaluateSalaryFormula(comp.formula, baseEnv);
    const amountMinor = comp.prorate ? Math.round(fullAmountMinor * ratio) : fullAmountMinor;
    // Keep unprorated value in formula env so dependent components (e.g. HRA = basic * 0.4) are prorated once.
    baseEnv[comp.code.toLowerCase()] = fullAmountMinor;
    baseEnv[comp.code.toUpperCase()] = fullAmountMinor;

    fullGrossMinor += fullAmountMinor;
    grossMinor += amountMinor;
    if (comp.inWages) inWagesMinor += amountMinor;
    if (comp.taxable) taxableMonthlyEarningsMinor += amountMinor;

    if (amountMinor > 0 || fullAmountMinor > 0) {
      lines.push({
        code: comp.code,
        kind: "earning",
        amountMinor,
        baseMinor: fullAmountMinor,
        formula: comp.formula,
        accountRole: comp.accountRole || "salary_expense",
      });
    }
  }

  if ((inputs.bonusMinor ?? 0) > 0) {
    const b = Math.round(inputs.bonusMinor!);
    grossMinor += b;
    fullGrossMinor += b;
    taxableMonthlyEarningsMinor += b;
    lines.push({
      code: "BONUS",
      kind: "earning",
      amountMinor: b,
      formula: "inputs.bonusMinor",
      accountRole: "salary_expense",
    });
  }

  // Same rate as the old engine: full basic / 26 days / 8 hours, times 1.5.
  const overtimeHours = [...attByDate.values()].reduce((h, a) => h + Math.max(0, Number(a.overtime ?? a.otHours) || 0), 0);
  const overtimeMinor = Math.round((baseEnv.basic / 26 / 8) * 1.5 * overtimeHours);
  if (overtimeMinor > 0) {
    grossMinor += overtimeMinor;
    fullGrossMinor += overtimeMinor;
    lines.push({
      code: "OVERTIME",
      kind: "earning",
      amountMinor: overtimeMinor,
      formula: `basic / 26 / 8 * 1.5 * ${overtimeHours} h`,
      accountRole: "salary_expense",
    });
  }

  const lopMinor = Math.max(0, fullGrossMinor - grossMinor);

  // Code on Wages 50% rule: if excluded allowances exceed ratio of total remuneration, add excess to PF wages
  const pfParams = (schemes.PF?.params ?? {
    employeeRatePercent: 12,
    employerRatePercent: 12,
    wageCeilingMinor: 1500000,
    capEmployeeToCeiling: false,
    codeOnWagesAddBackRatio: 0.5,
  }) as {
    employeeRatePercent: number;
    employerRatePercent: number;
    wageCeilingMinor: number;
    capEmployeeToCeiling?: boolean;
    codeOnWagesAddBackRatio?: number;
  };
  const excludedMinor = Math.max(0, grossMinor - inWagesMinor);
  const addBackRatio = pfParams.codeOnWagesAddBackRatio ?? 0.5;
  const maxExcludedMinor = Math.floor(grossMinor * addBackRatio);
  const wagesAddBackMinor = Math.max(0, excludedMinor - maxExcludedMinor);
  const wagesForPfMinor = Math.min(grossMinor, inWagesMinor + wagesAddBackMinor);

  let roomMinor = grossMinor;
  const takeDeduction = (amtMinor: number): number => {
    const capped = Math.max(0, Math.min(Math.round(amtMinor), roomMinor));
    roomMinor -= capped;
    return capped;
  };

  let deductionsMinor = 0;
  let employerMinor = 0;

  // PF Employee & Employer (EPS + Employer EPF + EDLI + PF Admin)
  if (grossMinor > 0 && wagesForPfMinor > 0) {
    const pfEmpBase = pfParams.capEmployeeToCeiling
      ? Math.min(wagesForPfMinor, pfParams.wageCeilingMinor)
      : wagesForPfMinor;
    const empPfMinor = takeDeduction((pfEmpBase * pfParams.employeeRatePercent) / 100);
    deductionsMinor += empPfMinor;
    lines.push({
      code: "PF_EMP",
      kind: "deduction",
      amountMinor: empPfMinor,
      baseMinor: pfEmpBase,
      rate: pfParams.employeeRatePercent,
      formula: `${pfParams.employeeRatePercent}% of wagesForPf`,
      schemeCode: "PF",
      accountRole: "pf_payable",
    });

    const totalEmployerPfMinor = Math.round((pfEmpBase * pfParams.employerRatePercent) / 100);
    const epsParams = (schemes.EPS?.params ?? { ratePercent: 8.33, wageCeilingMinor: 1500000, roundToRupee: true }) as {
      ratePercent: number;
      wageCeilingMinor?: number;
      roundToRupee?: boolean;
    };
    const epsBase = Math.min(wagesForPfMinor, epsParams.wageCeilingMinor ?? pfParams.wageCeilingMinor);
    const epsMinor = Math.min(
      totalEmployerPfMinor,
      roundStatutoryMinor((epsBase * epsParams.ratePercent) / 100, epsParams.roundToRupee),
    );
    const employerEpfMinor = Math.max(0, totalEmployerPfMinor - epsMinor);
    employerMinor += epsMinor + employerEpfMinor;

    lines.push({
      code: "EMPLOYER_EPS",
      kind: "employer_contribution",
      amountMinor: epsMinor,
      baseMinor: epsBase,
      rate: epsParams.ratePercent,
      formula: `${epsParams.ratePercent}% capped at ceiling`,
      schemeCode: "EPS",
      accountRole: "employer_statutory_expense",
    });
    lines.push({
      code: "EMPLOYER_EPF",
      kind: "employer_contribution",
      amountMinor: employerEpfMinor,
      baseMinor: pfEmpBase,
      formula: "employer_pf_total - employer_eps",
      schemeCode: "PF",
      accountRole: "employer_statutory_expense",
    });

    const edliParams = (schemes.EDLI?.params ?? { ratePercent: 0.5, wageCeilingMinor: 1500000, roundToRupee: true }) as {
      ratePercent: number;
      wageCeilingMinor?: number;
      roundToRupee?: boolean;
    };
    const edliBase = Math.min(wagesForPfMinor, edliParams.wageCeilingMinor ?? pfParams.wageCeilingMinor);
    const edliMinor = roundStatutoryMinor((edliBase * edliParams.ratePercent) / 100, edliParams.roundToRupee);
    employerMinor += edliMinor;
    lines.push({
      code: "EDLI",
      kind: "employer_contribution",
      amountMinor: edliMinor,
      baseMinor: edliBase,
      rate: edliParams.ratePercent,
      formula: `${edliParams.ratePercent}% of ceiling`,
      schemeCode: "EDLI",
      accountRole: "employer_statutory_expense",
    });

    const adminParams = (schemes.PF_ADMIN?.params ?? { ratePercent: 0.5, roundToRupee: true }) as {
      ratePercent: number;
      minAmountMinor?: number;
      roundToRupee?: boolean;
    };
    const adminMinor = Math.max(
      adminParams.minAmountMinor ?? 0,
      roundStatutoryMinor((wagesForPfMinor * adminParams.ratePercent) / 100, adminParams.roundToRupee),
    );
    employerMinor += adminMinor;
    lines.push({
      code: "PF_ADMIN",
      kind: "employer_contribution",
      amountMinor: adminMinor,
      baseMinor: wagesForPfMinor,
      rate: adminParams.ratePercent,
      formula: `${adminParams.ratePercent}% of wagesForPf`,
      schemeCode: "PF_ADMIN",
      accountRole: "employer_statutory_expense",
    });
  }

  // ESI when earned gross without overtime <= threshold; overtime still bears the contribution
  const esiParams = schemes.ESI?.params as
    | { employeeRatePercent: number; employerRatePercent: number; wageThresholdMinor: number }
    | undefined;
  if (esiParams && grossMinor > 0 && grossMinor - overtimeMinor <= esiParams.wageThresholdMinor) {
    const empEsi = takeDeduction((grossMinor * esiParams.employeeRatePercent) / 100);
    const emrEsi = Math.round((grossMinor * esiParams.employerRatePercent) / 100);
    deductionsMinor += empEsi;
    employerMinor += emrEsi;
    if (empEsi > 0) {
      lines.push({
        code: "ESI_EMP",
        kind: "deduction",
        amountMinor: empEsi,
        baseMinor: grossMinor,
        rate: esiParams.employeeRatePercent,
        formula: `${esiParams.employeeRatePercent}% of gross`,
        schemeCode: "ESI",
        accountRole: "esi_payable",
      });
    }
    if (emrEsi > 0) {
      lines.push({
        code: "EMPLOYER_ESI",
        kind: "employer_contribution",
        amountMinor: emrEsi,
        baseMinor: grossMinor,
        rate: esiParams.employerRatePercent,
        formula: `${esiParams.employerRatePercent}% of gross`,
        schemeCode: "ESI",
        accountRole: "employer_statutory_expense",
      });
    }
  }

  // PT from state slab
  const ptParams = schemes.PT?.params as
    | { slabs: Array<{ minGrossMinor: number; maxGrossMinor: number | null; taxMinor: number; februaryTaxMinor?: number }> }
    | undefined;
  if (ptParams && grossMinor > 0) {
    const slab = ptParams.slabs.find(
      (s) => grossMinor >= s.minGrossMinor && (s.maxGrossMinor === null || grossMinor <= s.maxGrossMinor),
    );
    const rawPt = slab ? (period.month === 2 && slab.februaryTaxMinor !== undefined ? slab.februaryTaxMinor : slab.taxMinor) : 0;
    const ptMinor = takeDeduction(rawPt);
    deductionsMinor += ptMinor;
    if (ptMinor > 0) {
      lines.push({
        code: "PT",
        kind: "deduction",
        amountMinor: ptMinor,
        baseMinor: grossMinor,
        formula: `state ${employee.workStateCode || "default"} PT slab`,
        schemeCode: "PT",
        accountRole: "pt_payable",
      });
    }
  }

  // LWF by month applicability
  const lwfParams = schemes.LWF?.params as { months: number[]; employeeMinor: number; employerMinor: number } | undefined;
  if (lwfParams && grossMinor > 0 && lwfParams.months.includes(period.month)) {
    const empLwf = takeDeduction(lwfParams.employeeMinor);
    const emrLwf = Math.round(lwfParams.employerMinor);
    deductionsMinor += empLwf;
    employerMinor += emrLwf;
    if (empLwf > 0) {
      lines.push({
        code: "LWF_EMP",
        kind: "deduction",
        amountMinor: empLwf,
        formula: "state LWF table",
        schemeCode: "LWF",
        accountRole: "lwf_payable",
      });
    }
    if (emrLwf > 0) {
      lines.push({
        code: "EMPLOYER_LWF",
        kind: "employer_contribution",
        amountMinor: emrLwf,
        formula: "state LWF employer",
        schemeCode: "LWF",
        accountRole: "employer_statutory_expense",
      });
    }
  }

  // TDS section 392 projection
  const regime = employee.taxRegime ?? "new";
  const tdsParams = schemes.TDS_392?.params as
    | {
        newRegime: { standardDeductionMinor: number; rebateThresholdMinor: number; cessPercent: number; slabs: Array<{ upToMinor: number | null; ratePercent: number }> };
        oldRegime: { standardDeductionMinor: number; rebateThresholdMinor: number; cessPercent: number; slabs: Array<{ upToMinor: number | null; ratePercent: number }> };
      }
    | undefined;
  const spec = tdsParams ? (regime === "old" ? tdsParams.oldRegime : tdsParams.newRegime) : undefined;
  const remainingMonths = period.month >= 4 ? 16 - period.month : 4 - period.month;
  // Count FY months already elapsed before this period for an active employee when caller omits YTD figures.
  const fyStartYear = period.month >= 4 ? period.year : period.year - 1;
  const fyStartMonthIdx = fyStartYear * 12 + 3; // April (0-based month 3)
  const curMonthIdx = period.year * 12 + (period.month - 1);
  const joinDt = employee.dateOfJoining ? new Date(employee.dateOfJoining) : new Date(Date.UTC(1970, 0, 1));
  const joinMonthIdx = joinDt.getUTCFullYear() * 12 + joinDt.getUTCMonth();
  const elapsedActiveMonths = Math.max(0, curMonthIdx - Math.max(fyStartMonthIdx, joinMonthIdx));
  const ytdOmitted = inputs.ytdTaxableIncomeMinor === undefined;
  const ytdTaxable = inputs.ytdTaxableIncomeMinor ?? 0;
  const projMonths = ytdOmitted
    ? Math.max(1, elapsedActiveMonths + remainingMonths)
    : Math.max(1, remainingMonths);
  const projectedAnnualGross = ytdTaxable + taxableMonthlyEarningsMinor * projMonths + overtimeMinor; // overtime is not a monthly amount
  const oldExemptions =
    regime === "old"
      ? (employee.declarations?.hraRentYearlyMinor ?? 0) +
        (employee.declarations?.sec80CMinor ?? 0) +
        (employee.declarations?.sec80DMinor ?? 0) +
        (employee.declarations?.homeLoanInterestMinor ?? 0) +
        (employee.declarations?.otherExemptionsMinor ?? 0)
      : 0;
  const stdDed = spec?.standardDeductionMinor ?? 7500000;
  const projectedAnnualTaxableMinor = Math.max(0, projectedAnnualGross - stdDed - oldExemptions);
  let annualTaxMinor = 0;
  if (spec && projectedAnnualTaxableMinor > spec.rebateThresholdMinor) {
    const baseTax = computeAnnualSlabTax(projectedAnnualTaxableMinor, spec.slabs);
    annualTaxMinor = Math.round(baseTax * (1 + spec.cessPercent / 100));
  }
  const ytdTdsMinor = inputs.ytdTdsMinor ?? 0;
  const tdsDivisor = ytdOmitted && inputs.ytdTdsMinor === undefined ? projMonths : Math.max(1, remainingMonths);
  const projectedMonthlyTds = Math.max(0, Math.round((annualTaxMinor - ytdTdsMinor) / tdsDivisor));
  const tdsThisMonthMinor = takeDeduction(inputs.tdsOverrideMinor !== undefined ? inputs.tdsOverrideMinor : projectedMonthlyTds);
  deductionsMinor += tdsThisMonthMinor;
  if (tdsThisMonthMinor > 0) {
    lines.push({
      code: "TDS_392",
      kind: "deduction",
      amountMinor: tdsThisMonthMinor,
      baseMinor: projectedAnnualTaxableMinor,
      formula: inputs.tdsOverrideMinor !== undefined ? "inputs.tdsOverrideMinor" : `s.392 (${regime} regime projection)`,
      schemeCode: "TDS_392",
      accountRole: "tds_payable",
    });
  }

  if ((inputs.otherDeductionsMinor ?? 0) > 0) {
    const od = takeDeduction(inputs.otherDeductionsMinor!);
    deductionsMinor += od;
    if (od > 0) {
      lines.push({
        code: "OTHER_DED",
        kind: "deduction",
        amountMinor: od,
        formula: "inputs.otherDeductionsMinor",
        accountRole: "salary_payable",
      });
    }
  }

  const netMinor = Math.max(0, grossMinor - deductionsMinor);

  return {
    employeeId: String(employee._id),
    days: {
      calendar: calendarDays,
      payable,
      lop,
      present,
      leave,
    },
    lines,
    wagesForPfMinor,
    wagesAddBackMinor,
    tax: {
      regime,
      projectedAnnualTaxableMinor,
      annualTaxMinor,
      tdsThisMonthMinor,
      ytdTdsMinor,
    },
    grossMinor,
    deductionsMinor,
    employerMinor,
    netMinor,
    lopMinor,
    overtimeHours,
    assumptions,
  };
}

export async function isKernelHrEnabled(tenantId: string, session?: ClientSession | null): Promise<boolean> {
  const org = await Organization.findOne({ subdomain: tenantId }, "settings.kernel.hr.enabled")
    .session(session ?? null)
    .lean<{ settings?: { kernel?: { hr?: { enabled?: boolean } } } }>();
  if (org?.settings?.kernel?.hr?.enabled !== undefined) {
    return Boolean(org.settings.kernel.hr.enabled);
  }
  const byId = mongoose.isValidObjectId(tenantId)
    ? await Organization.findById(tenantId, "settings.kernel.hr.enabled")
        .session(session ?? null)
        .lean<{ settings?: { kernel?: { hr?: { enabled?: boolean } } } }>()
    : null;
  return Boolean(byId?.settings?.kernel?.hr?.enabled);
}

/** Kernel action: lock attendance/inputs for payroll run period. */
export async function lockInputsPayrollEffects(ctx: {
  tenantId: string;
  doc: any;
  actor: { id: string };
  session: ClientSession | null;
}) {
  const now = new Date();
  await Attendance.updateMany(
    {
      tenantId: ctx.tenantId,
      date: { $gte: ctx.doc.payrollPeriod.startDate, $lte: ctx.doc.payrollPeriod.endDate },
      isLocked: false,
    },
    { $set: { isLocked: true, lockedBy: ctx.actor.id, lockedAt: now } },
    { session: ctx.session ?? undefined },
  );
  return {
    kernelMode: true,
    inputsLockedAt: now,
    inputsLockedBy: ctx.actor.id,
    attendanceLockedAt: now,
    attendanceLockedBy: ctx.actor.id,
  };
}

/** Kernel action: compute payslips in integer paise and store Payslip docs + tiesOut Payroll lines. */
export async function computePayrollRunEffects(ctx: {
  tenantId: string;
  doc: any;
  actor: { id: string };
  payload?: Record<string, unknown>;
  session: ClientSession | null;
}) {
  const period = {
    month: Number(ctx.doc.payrollPeriod.month),
    year: Number(ctx.doc.payrollPeriod.year),
    from: new Date(ctx.doc.payrollPeriod.startDate),
    to: new Date(ctx.doc.payrollPeriod.endDate),
  };

  const empQuery: Record<string, unknown> = {
    tenantId: ctx.tenantId,
    lifecycleStatus: { $in: ["active", "on_notice"] },
  };
  if (ctx.doc.departmentId) empQuery.departmentId = ctx.doc.departmentId;
  if (ctx.doc.scope?.employeeIds?.length) empQuery._id = { $in: ctx.doc.scope.employeeIds };

  const employees = await Employee.find(empQuery).session(ctx.session ?? null).lean<any[]>();
  const empIds = employees.map((e) => e._id);
  const structureIds = employees.map((e) => e.structureId).filter(Boolean);
  const fyStartYear = period.month >= 4 ? period.year : period.year - 1;
  const fyStartDate = new Date(Date.UTC(fyStartYear, 3, 1));
  const [structures, allAttendance, allLeaves, allDepts, priorFyRuns] = await Promise.all([
    structureIds.length
      ? SalaryStructure.find({ tenantId: ctx.tenantId, _id: { $in: structureIds } }).session(ctx.session ?? null).lean<any[]>()
      : Promise.resolve([]),
    Attendance.find({
      tenantId: ctx.tenantId,
      employeeId: { $in: empIds },
      date: { $gte: period.from, $lte: period.to },
    })
      .session(ctx.session ?? null)
      .lean<any[]>(),
    LeaveRequest.find({
      tenantId: ctx.tenantId,
      employeeId: { $in: empIds },
      status: "approved",
      startDate: { $lte: period.to },
      endDate: { $gte: period.from },
    })
      .session(ctx.session ?? null)
      .lean<any[]>(),
    Department.find({ tenantId: ctx.tenantId }).session(ctx.session ?? null).lean<any[]>(),
    Payroll.find({
      tenantId: ctx.tenantId,
      _id: { $ne: ctx.doc._id },
      status: { $in: [PAYROLL_KERNEL_STATE.FINALISED, PAYROLL_KERNEL_STATE.PAID, "disbursed", "posted_to_gl"] },
      "payrollPeriod.endDate": { $gte: fyStartDate, $lt: period.from },
    })
      .select("_id")
      .session(ctx.session ?? null)
      .lean<Array<{ _id: unknown }>>(),
  ]);

  const ytdByEmp = new Map<string, { taxableMinor: number; tdsMinor: number }>();
  if (priorFyRuns.length && empIds.length) {
    const priorSlips = await Payslip.find({
      tenantId: ctx.tenantId,
      runId: { $in: priorFyRuns.map((r) => r._id) },
      employeeId: { $in: empIds },
    })
      .select("employeeId grossMinor tax.tdsThisMonthMinor")
      .session(ctx.session ?? null)
      .lean<Array<{ employeeId: unknown; grossMinor?: number; tax?: { tdsThisMonthMinor?: number } }>>();
    for (const ps of priorSlips) {
      const k = String(ps.employeeId);
      const cur = ytdByEmp.get(k) ?? { taxableMinor: 0, tdsMinor: 0 };
      cur.taxableMinor += Math.round(ps.grossMinor ?? 0);
      cur.tdsMinor += Math.round(ps.tax?.tdsThisMonthMinor ?? 0);
      ytdByEmp.set(k, cur);
    }
  }

  const structById = new Map(structures.map((s) => [String(s._id), s]));
  const deptById = new Map(allDepts.map((d) => [String(d._id), d]));
  const attByEmp = new Map<string, any[]>();
  for (const a of allAttendance) {
    const k = String(a.employeeId);
    if (!attByEmp.has(k)) attByEmp.set(k, []);
    attByEmp.get(k)!.push(a);
  }
  const lvByEmp = new Map<string, any[]>();
  for (const l of allLeaves) {
    const k = String(l.employeeId);
    if (!lvByEmp.has(k)) lvByEmp.set(k, []);
    lvByEmp.get(k)!.push(l);
  }

  const assumePresent = Boolean(ctx.payload?.assumePresent ?? ctx.doc.assumePresent);
  const overrides = (ctx.payload?.employeeInputs as Record<string, PayslipExtraInputs>) ?? {};
  const schemeVersions: Record<string, string> = {};

  const payslipDocs: any[] = [];
  const lineItems: any[] = [];
  let grossMinor = 0;
  let deductionsMinor = 0;
  let employerMinor = 0;
  let netMinor = 0;
  let lopMinor = 0;

  for (const emp of employees) {
    const state = emp.workStateCode ?? emp.address?.state ?? "KA";
    const schemes = await resolveEffectiveSchemes(ctx.tenantId, period.to, state, ctx.session);
    for (const [k, v] of Object.entries(schemes)) {
      if (v) schemeVersions[`${k}:${state}`] = new Date(v.effectiveFrom).toISOString();
    }

    const empOverride = overrides[String(emp._id)] ?? overrides[emp.employeeCode] ?? {};
    const priorYtd = ytdByEmp.get(String(emp._id));
    const computed = computePayslip(
      emp,
      emp.structureId ? structById.get(String(emp.structureId)) ?? null : null,
      period,
      attByEmp.get(String(emp._id)) ?? [],
      {
        ...(priorYtd
          ? { ytdTaxableIncomeMinor: priorYtd.taxableMinor, ytdTdsMinor: priorYtd.tdsMinor }
          : {}),
        ...empOverride,
        leaves: [...(lvByEmp.get(String(emp._id)) ?? []), ...(empOverride.leaves ?? [])],
      },
      schemes,
      { assumePresent },
    );

    const { dims } = await resolveDocumentDimensions({
      tenantId: ctx.tenantId,
      eventType: "hr.payroll.finalised",
      orgUnitId: emp.orgUnitId ? String(emp.orgUnitId) : undefined,
      explicitDims: emp.departmentId
        ? { department: deptById.get(String(emp.departmentId))?.code || String(emp.departmentId) }
        : undefined,
    });

    payslipDocs.push({
      tenantId: ctx.tenantId,
      runId: ctx.doc._id,
      employeeId: emp._id,
      ...(emp.partyId ? { partyId: emp.partyId } : {}),
      ...(emp.orgUnitId ? { orgUnitId: emp.orgUnitId } : {}),
      workStateCode: state,
      days: computed.days,
      lines: computed.lines,
      wagesForPfMinor: computed.wagesForPfMinor,
      wagesAddBackMinor: computed.wagesAddBackMinor,
      tax: computed.tax,
      grossMinor: computed.grossMinor,
      deductionsMinor: computed.deductionsMinor,
      employerMinor: computed.employerMinor,
      netMinor: computed.netMinor,
      lopMinor: computed.lopMinor,
      assumptions: computed.assumptions,
      dims: {
        ...(dims.branch ? { branchId: dims.branch } : {}),
        ...(dims.department ? { departmentId: dims.department } : {}),
        ...(dims.costCentre ? { costCenterId: dims.costCentre } : {}),
        ...(dims.project ? { projectId: dims.project } : {}),
      },
    });

    const findDed = (c: string) => (computed.lines.find((l) => l.code === c)?.amountMinor ?? 0) / 100;
    const findEarn = (c: string) => (computed.lines.find((l) => l.code === c)?.amountMinor ?? 0) / 100;
    lineItems.push({
      employeeId: emp._id,
      employeeCode: emp.employeeCode || String(emp._id),
      employeeName: [emp.firstName, emp.lastName].filter(Boolean).join(" ") || emp.employeeCode || String(emp._id),
      basic: findEarn("BASIC"),
      hra: findEarn("HRA"),
      da: findEarn("DA"),
      specialAllowance: findEarn("SPECIAL"),
      // The stored run keeps overtime beside gross, as the old engine does; payslips carry it inside gross.
      grossSalary: computed.grossMinor / 100 - findEarn("OVERTIME"),
      deductions: {
        pf: findDed("PF_EMP"),
        esi: findDed("ESI_EMP"),
        professionalTax: findDed("PT"),
        tds: findDed("TDS_392"),
        otherDeductions: findDed("LWF_EMP") + findDed("OTHER_DED"),
        totalDeductions: computed.deductionsMinor / 100,
      },
      netSalary: computed.netMinor / 100,
      daysWorked: computed.days.payable,
      daysAbsent: computed.days.lop,
      overtime: computed.overtimeHours,
      overtimeAmount: findEarn("OVERTIME"),
      lossOfPay: computed.lopMinor / 100,
    });

    grossMinor += computed.grossMinor;
    deductionsMinor += computed.deductionsMinor;
    employerMinor += computed.employerMinor;
    netMinor += computed.netMinor;
    lopMinor += computed.lopMinor;
  }

  const totalOvertime = lineItems.reduce((t, l) => t + l.overtimeAmount, 0);
  await Payslip.deleteMany({ tenantId: ctx.tenantId, runId: ctx.doc._id }, { session: ctx.session ?? undefined });
  if (payslipDocs.length) {
    await Payslip.insertMany(payslipDocs, { session: ctx.session ?? undefined });
  }

  return {
    kernelMode: true,
    assumePresent,
    lineItems,
    totals: {
      totalGross: grossMinor / 100 - totalOvertime,
      totalDeductions: deductionsMinor / 100,
      totalNet: netMinor / 100,
      totalOvertime,
      totalLOP: lopMinor / 100,
      currency: "INR",
    },
    kernelTotals: {
      grossMinor,
      deductionsMinor,
      employerMinor,
      netMinor,
      headcount: payslipDocs.length,
    },
    schemeVersions,
    computedAt: new Date(),
    computedBy: ctx.actor.id,
  };
}

/**
 * Kernel action: finalise payroll run -> aggregates Payslips by department dimension & role (never per employee)
 * and emits `hr.payroll.finalised` v2 through `postEvent`.
 */
export async function finalisePayrollRunEffects(ctx: {
  tenantId: string;
  doc: any;
  actor: { id: string; name?: string; role?: string };
  session: ClientSession | null;
}) {
  const payslips = await Payslip.find({ tenantId: ctx.tenantId, runId: ctx.doc._id })
    .session(ctx.session ?? null)
    .lean<any[]>();
  if (!payslips.length) {
    throw new PayrollEngineError("NO_PAYSLIPS", 422, "Cannot finalise payroll run with no computed payslips.");
  }

  // Group expense costLines by (accountRole, dims) and aggregate liabilities across all employees
  const costBuckets = new Map<string, { code: string; accountRole: string; amountMinor: number; dims: Record<string, string> }>();
  const liabilityTotals = {
    pfMinor: 0,
    esiMinor: 0,
    ptMinor: 0,
    lwfMinor: 0,
    tdsMinor: 0,
    netPayMinor: 0,
  };

  for (const ps of payslips) {
    const dims: Record<string, string> = {};
    if (ps.dims?.departmentId) dims.departmentId = ps.dims.departmentId;
    if (ps.dims?.costCenterId) dims.costCenterId = ps.dims.costCenterId;
    if (ps.dims?.branchId) dims.branchId = ps.dims.branchId;
    const dimsKey = JSON.stringify(dims);

    liabilityTotals.netPayMinor += Math.round(ps.netMinor ?? 0);

    for (const line of ps.lines ?? []) {
      const amt = Math.round(line.amountMinor ?? 0);
      if (amt <= 0) continue;
      if (line.kind === "earning" || line.kind === "employer_contribution") {
        const role = line.accountRole || "salary_expense";
        const codeGroup = line.kind === "employer_contribution" ? "EMPLOYER_STATUTORY" : "SALARY_EXPENSE";
        const key = `${codeGroup}:${role}:${dimsKey}`;
        const cur = costBuckets.get(key) ?? { code: codeGroup, accountRole: role, amountMinor: 0, dims };
        cur.amountMinor += amt;
        costBuckets.set(key, cur);

        if (line.code === "EMPLOYER_EPS" || line.code === "EMPLOYER_EPF" || line.code === "EDLI" || line.code === "PF_ADMIN") {
          liabilityTotals.pfMinor += amt;
        } else if (line.code === "EMPLOYER_ESI") {
          liabilityTotals.esiMinor += amt;
        } else if (line.code === "EMPLOYER_LWF") {
          liabilityTotals.lwfMinor += amt;
        }
      } else if (line.kind === "deduction") {
        if (line.code === "PF_EMP") liabilityTotals.pfMinor += amt;
        else if (line.code === "ESI_EMP") liabilityTotals.esiMinor += amt;
        else if (line.code === "PT") liabilityTotals.ptMinor += amt;
        else if (line.code === "LWF_EMP") liabilityTotals.lwfMinor += amt;
        else if (line.code === "TDS_392") liabilityTotals.tdsMinor += amt;
        else liabilityTotals.netPayMinor += amt; // other_ded remains within payable until cleared
      }
    }
  }

  const costLines = Array.from(costBuckets.values()).map((c) => ({
    code: c.code,
    accountRole: c.accountRole,
    amount: c.amountMinor / 100,
    dims: Object.keys(c.dims).length ? c.dims : undefined,
  }));

  const liabilities: Array<{ code: string; role: string; amount: number; tax?: Record<string, unknown> }> = [];
  if (liabilityTotals.pfMinor > 0) {
    liabilities.push({ code: "PF_PAYABLE", role: "pf_payable", amount: liabilityTotals.pfMinor / 100 });
  }
  if (liabilityTotals.esiMinor > 0) {
    liabilities.push({ code: "ESI_PAYABLE", role: "esi_payable", amount: liabilityTotals.esiMinor / 100 });
  }
  if (liabilityTotals.ptMinor > 0) {
    liabilities.push({ code: "PT_PAYABLE", role: "pt_payable", amount: liabilityTotals.ptMinor / 100 });
  }
  if (liabilityTotals.lwfMinor > 0) {
    liabilities.push({ code: "LWF_PAYABLE", role: "lwf_payable", amount: liabilityTotals.lwfMinor / 100 });
  }
  if (liabilityTotals.tdsMinor > 0) {
    liabilities.push({
      code: "TDS_392_PAYABLE",
      role: "tds_payable",
      amount: liabilityTotals.tdsMinor / 100,
      tax: { section: "392", kind: "TDS" },
    });
  }

  const periodEnd = new Date(ctx.doc.payrollPeriod.endDate);
  const periodLabel = `${String(ctx.doc.payrollPeriod.month).padStart(2, "0")}-${ctx.doc.payrollPeriod.year}`;

  const posted = await postEvent(
    {
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.actor.id, name: ctx.actor.name, role: ctx.actor.role },
      session: ctx.session,
    },
    {
      type: "hr.payroll.finalised",
      version: 2,
      docId: String(ctx.doc._id),
      docNumber: String(ctx.doc.payrollCode),
      occurredAt: periodEnd, // P-02: accrual posts on the last day of the pay period
      module: "hr",
      payload: {
        docNumber: String(ctx.doc.payrollCode),
        payrollRunId: String(ctx.doc._id),
        periodLabel,
        costLines,
        net: liabilityTotals.netPayMinor / 100,
        liabilities,
      },
    },
  );

  if (posted.ok === false) {
    throw new PayrollEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
  }

  return {
    finalisedAt: new Date(),
    finalisedBy: ctx.actor.id,
    salaryExpenseJournalId: posted.entryId,
    journalEntryId: posted.entryId,
  };
}

/** A run always covers the whole IST calendar month; dates sent by the client are ignored. */
export function payrollMonthPeriod(raw: unknown) {
  const { month: m, year: y } = (raw ?? {}) as { month?: unknown; year?: unknown };
  const month = Number(m);
  const year = Number(y);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new KernelError("VALIDATION_ERROR", "Payroll period needs a valid month (1-12) and year.");
  }
  const ym = `${year}-${String(month).padStart(2, "0")}`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { month, year, startDate: new Date(`${ym}-01T00:00:00+05:30`), endDate: new Date(`${ym}-${lastDay}T23:59:59.999+05:30`) };
}

/**
 * One active run per month and employee: a whole-company run and any department run overlap. The unique index on
 * Payroll catches two equal runs created at the same moment; `lock_inputs` checks again for a whole-company and a
 * department run created together.
 */
export async function assertNoActivePayrollRun(tenantId: string, run: Record<string, any>, session: ClientSession | null) {
  const { month, year } = run.payrollPeriod;
  const other = await Payroll.findOne({
    tenantId,
    "payrollPeriod.month": month,
    "payrollPeriod.year": year,
    ...(run.departmentId ? { departmentId: { $in: [run.departmentId, null] } } : {}),
    status: { $in: PAYROLL_ACTIVE_STATUS_VALUES },
    ...(run._id ? { _id: { $ne: run._id } } : {}),
  }, "payrollCode").session(session).lean<{ payrollCode: string } | null>();
  if (other) {
    throw new KernelError("CONFLICT", `Payroll ${other.payrollCode} already covers ${month}/${year} for ${run.departmentId ? "this department" : "some or all departments"}. Cancel or reject it first.`);
  }
}

/** Kernel action: mark payroll run paid after bank confirmation (`hr.payroll.paid`). */
export async function markPayrollPaidEffects(ctx: {
  tenantId: string;
  doc: any;
  actor: { id: string; name?: string; role?: string };
  payload?: Record<string, unknown>;
  session: ClientSession | null;
}) {
  const netMinor = ctx.doc.kernelTotals?.netMinor ?? Math.round((ctx.doc.totals?.totalNet ?? 0) * 100);
  if (netMinor <= 0) {
    return { paidAt: new Date(), paidBy: ctx.actor.id, disbursedAt: new Date(), disbursedBy: ctx.actor.id };
  }

  const bankAccountId = String(ctx.payload?.bankAccountId ?? "");
  const bank = mongoose.isValidObjectId(bankAccountId)
    ? await Account.exists({
        ...(await bankCashFilter(ctx.tenantId)),
        _id: bankAccountId,
        tenantId: ctx.tenantId,
        isActive: { $ne: false },
        status: { $ne: "inactive" },
      }).session(ctx.session)
    : null;
  if (!bank) throw new KernelError("VALIDATION_ERROR", "Select the bank account the salaries were paid from.", { field: "bankAccountId" });

  const paidOn = ctx.payload?.paidAt ? new Date(String(ctx.payload.paidAt)) : new Date();
  const posted = await postEvent(
    {
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.actor.id, name: ctx.actor.name, role: ctx.actor.role },
      session: ctx.session,
    },
    {
      type: "hr.payroll.paid",
      version: 1,
      docId: String(ctx.doc._id),
      docNumber: String(ctx.doc.payrollCode),
      occurredAt: paidOn,
      module: "hr",
      payload: {
        docNumber: String(ctx.doc.payrollCode),
        payrollRunId: String(ctx.doc._id),
        net: netMinor / 100,
        bankAccountId,
        disbursementRef: String(ctx.payload?.disbursementRef ?? ""),
      },
    },
  );

  if (posted.ok === false) {
    throw new PayrollEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
  }

  await Payslip.updateMany(
    { tenantId: ctx.tenantId, runId: ctx.doc._id },
    { $set: { bankStatus: "paid" } },
    { session: ctx.session ?? undefined },
  );

  return {
    paidAt: paidOn,
    paidBy: ctx.actor.id,
    disbursedAt: paidOn,
    disbursedBy: ctx.actor.id,
    disbursementRef: String(ctx.payload?.disbursementRef ?? ""),
    disbursementJournalId: posted.entryId,
  };
}

/** Review console helper: returns payslips for a run compared to the previous finalised run, flagging net variances above `varianceOver`. */
export async function getPayrollReviewConsole(
  tenantId: string,
  runId: string,
  varianceOver = 0.1,
) {
  const run = await Payroll.findOne({ _id: runId, tenantId }).lean<any>();
  if (!run) throw new PayrollEngineError("PAYROLL_NOT_FOUND", 404, "Payroll run not found.");

  const currentSlips = await Payslip.find({ tenantId, runId })
    .populate("employeeId", "employeeCode firstName lastName")
    .lean<any[]>();

  const prevRun = await Payroll.findOne({
    tenantId,
    _id: { $ne: run._id },
    status: { $in: [PAYROLL_KERNEL_STATE.FINALISED, PAYROLL_KERNEL_STATE.PAID, "approved", "posted_to_gl"] },
    "payrollPeriod.endDate": { $lt: run.payrollPeriod.startDate },
  })
    .sort({ "payrollPeriod.endDate": -1 })
    .lean<any>();

  const prevSlips = prevRun
    ? await Payslip.find({ tenantId, runId: prevRun._id }).lean<any[]>()
    : [];
  const prevByEmp = new Map(prevSlips.map((s) => [String(s.employeeId), s]));

  const rows = currentSlips.map((s) => {
    const emp = s.employeeId as any;
    const empIdStr = String(emp?._id ?? s.employeeId);
    const prev = prevByEmp.get(empIdStr);
    const prevNetMinor = prev ? Number(prev.netMinor ?? 0) : null;
    const variancePct =
      prevNetMinor !== null && prevNetMinor > 0
        ? (Number(s.netMinor) - prevNetMinor) / prevNetMinor
        : null;
    const flagged = variancePct !== null && Math.abs(variancePct) > varianceOver;

    return {
      payslipId: String(s._id),
      employeeId: empIdStr,
      employeeCode: emp?.employeeCode ?? "",
      employeeName: [emp?.firstName, emp?.lastName].filter(Boolean).join(" "),
      grossMinor: s.grossMinor,
      deductionsMinor: s.deductionsMinor,
      employerMinor: s.employerMinor,
      netMinor: s.netMinor,
      previousNetMinor: prevNetMinor,
      variancePct: variancePct !== null ? Number((variancePct * 100).toFixed(2)) : null,
      flagged,
      assumptions: s.assumptions ?? [],
    };
  });

  return {
    run: {
      id: String(run._id),
      payrollCode: run.payrollCode,
      status: run.status,
      period: run.payrollPeriod,
      kernelTotals: run.kernelTotals,
    },
    previousRunId: prevRun ? String(prevRun._id) : null,
    varianceThresholdPct: varianceOver * 100,
    rows,
  };
}

export async function explainPayslip(tenantId: string, payslipId: string) {
  const slip = await Payslip.findOne({ _id: payslipId, tenantId })
    .populate("runId", "payrollCode payrollPeriod schemeVersions status")
    .populate("employeeId", "employeeCode firstName lastName taxRegime workStateCode")
    .lean<any>();
  if (!slip) throw new PayrollEngineError("PAYSLIP_NOT_FOUND", 404, "Payslip not found.");

  return {
    payslipId: String(slip._id),
    run: slip.runId,
    employee: slip.employeeId,
    days: slip.days,
    wagesForPfMinor: slip.wagesForPfMinor,
    wagesAddBackMinor: slip.wagesAddBackMinor,
    tax: slip.tax,
    grossMinor: slip.grossMinor,
    deductionsMinor: slip.deductionsMinor,
    employerMinor: slip.employerMinor,
    netMinor: slip.netMinor,
    assumptions: slip.assumptions ?? [],
    lines: (slip.lines ?? []).map((l: any) => ({
      code: l.code,
      kind: l.kind,
      amountMinor: l.amountMinor,
      baseMinor: l.baseMinor,
      rate: l.rate,
      formula: l.formula,
      schemeCode: l.schemeCode,
      schemeEffectiveFrom: l.schemeCode && slip.runId?.schemeVersions
        ? slip.runId.schemeVersions[`${l.schemeCode}:${slip.workStateCode ?? "KA"}`] ?? null
        : null,
      accountRole: l.accountRole,
    })),
  };
}

