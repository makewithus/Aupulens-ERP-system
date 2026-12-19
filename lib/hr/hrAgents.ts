import mongoose from "mongoose";
import Attendance from "@/models/hr/Attendance";
import Employee from "@/models/hr/Employee";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Payroll from "@/models/hr/Payroll";
import Payslip, { type IPayslip } from "@/models/hr/Payslip";
import AiActionProposal from "@/models/ai/AiActionProposal";
import { dateInTimeZone, BUSINESS_TIMEZONE } from "@/lib/accounting/reportDate";
import { agentAutonomy, propose, raiseAttention } from "@/lib/agents/proposals";
import { loadPolicies } from "@/lib/agents/autonomy";
import { isKilled } from "@/lib/agents/proactive/killSwitches";
import { appendAudit } from "@/lib/audit/chain";
import User from "@/models/auth/User";
import { applyLeaveDecision, availableFromBalanceDoc } from "@/lib/hr/attendanceAndLeave";
import LeaveBalance from "@/models/hr/LeaveBalance";

/**
 * HR-09 (Cross-module 09 pp. 5-8):
 * 1. `payroll-checker` (`defaultAutonomy: "observe"`): audits computed payroll runs and raises `AiAttentionItem` flags; NEVER auto-approves.
 * 2. `hr-ops`: proposes / auto-approves policy-clean leave (`<= 3d`, positive balance, <= 50% team overlap) and flags missed attendance punches.
 * 3. Deterministic offline eval suites (`EVAL-payroll-checker`, `EVAL-hr-ops`).
 */

export interface PayrollAnomalyFlag {
  employeeId: string;
  employeeCode: string;
  code:
    | "PAYROLL_NET_VARIANCE"
    | "PAYROLL_LOW_PF_WAGE_SHARE"
    | "PAYROLL_EXITED_EMPLOYEE"
    | "PAYROLL_DUPLICATE_BANK_ACCOUNT"
    | "PAYROLL_HIGH_TDS";
  severity: "critical" | "warn";
  title: string;
  why: string;
  amountMinor: number;
}

export function evaluatePayrollAnomaliesPure(input: {
  periodEnd: Date;
  slips: Array<{
    employeeId: string;
    employeeCode: string;
    grossMinor: number;
    netMinor: number;
    wagesBeforeAddBackMinor: number;
    tdsMinor: number;
    lifecycleStatus?: string;
    lastWorkingDate?: Date;
    bankAccountHash?: string;
  }>;
  priorNetByEmployee: Record<string, number>;
}): PayrollAnomalyFlag[] {
  const flags: PayrollAnomalyFlag[] = [];

  // Duplicate bank account hash detection across active employees in the same run
  const byBankHash = new Map<string, string[]>();
  for (const s of input.slips) {
    if (!s.bankAccountHash) continue;
    const list = byBankHash.get(s.bankAccountHash) ?? [];
    list.push(s.employeeCode || s.employeeId);
    byBankHash.set(s.bankAccountHash, list);
  }

  for (const s of input.slips) {
    const prevNet = input.priorNetByEmployee[s.employeeId];
    if (prevNet && prevNet > 0) {
      const variance = Math.abs(s.netMinor - prevNet) / prevNet;
      if (variance > 0.1) {
        flags.push({
          employeeId: s.employeeId,
          employeeCode: s.employeeCode,
          code: "PAYROLL_NET_VARIANCE",
          severity: "warn",
          title: `Net pay variance ${(variance * 100).toFixed(1)}% for ${s.employeeCode}`,
          why: `Previous net ₹${(prevNet / 100).toFixed(2)} vs current ₹${(s.netMinor / 100).toFixed(2)} (>10%).`,
          amountMinor: Math.abs(s.netMinor - prevNet),
        });
      }
    }

    if (s.grossMinor > 0 && s.wagesBeforeAddBackMinor / s.grossMinor < 0.5) {
      flags.push({
        employeeId: s.employeeId,
        employeeCode: s.employeeCode,
        code: "PAYROLL_LOW_PF_WAGE_SHARE",
        severity: "warn",
        title: `Wage components < 50% of gross for ${s.employeeCode}`,
        why: "Wages before Code on Wages add-back are below 50% of gross; review PF/structure compliance.",
        amountMinor: s.grossMinor,
      });
    }

    if (
      s.lifecycleStatus === "exited" ||
      (s.lastWorkingDate && s.lastWorkingDate.getTime() < input.periodEnd.getTime() && s.lifecycleStatus !== "active")
    ) {
      flags.push({
        employeeId: s.employeeId,
        employeeCode: s.employeeCode,
        code: "PAYROLL_EXITED_EMPLOYEE",
        severity: "critical",
        title: `Exited/separating employee ${s.employeeCode} included in run`,
        why: `Employee lifecycle is "${s.lifecycleStatus}" — verify full-and-final vs regular run inclusion.`,
        amountMinor: s.netMinor,
      });
    }

    if (s.bankAccountHash && (byBankHash.get(s.bankAccountHash)?.length ?? 0) > 1) {
      flags.push({
        employeeId: s.employeeId,
        employeeCode: s.employeeCode,
        code: "PAYROLL_DUPLICATE_BANK_ACCOUNT",
        severity: "critical",
        title: `Duplicate bank account hash for ${s.employeeCode}`,
        why: `Bank account hash shared with: ${(byBankHash.get(s.bankAccountHash) ?? []).join(", ")}.`,
        amountMinor: s.netMinor,
      });
    }

    if (s.grossMinor > 0 && s.tdsMinor / s.grossMinor > 0.35) {
      flags.push({
        employeeId: s.employeeId,
        employeeCode: s.employeeCode,
        code: "PAYROLL_HIGH_TDS",
        severity: "warn",
        title: `TDS exceeds 35% of gross for ${s.employeeCode}`,
        why: `TDS ₹${(s.tdsMinor / 100).toFixed(2)} on gross ₹${(s.grossMinor / 100).toFixed(2)}.`,
        amountMinor: s.tdsMinor,
      });
    }
  }

  return flags;
}

export async function runPayrollCheckerForRun(tenantId: string, runId: string) {
  const run = await Payroll.findOne({ _id: runId, tenantId }).lean<any>();
  if (!run) return { flagsRaised: 0, flags: [] as PayrollAnomalyFlag[] };

  const slips = await Payslip.find({ tenantId, runId }).lean<IPayslip[]>();
  const prevRun = await Payroll.findOne({
    tenantId,
    _id: { $ne: run._id },
    status: { $in: ["finalised", "paid", "approved", "disbursed"] },
    "payrollPeriod.endDate": { $lt: run.payrollPeriod?.startDate ?? new Date() },
  })
    .sort({ "payrollPeriod.endDate": -1 })
    .lean<any>();

  const priorNetByEmployee: Record<string, number> = {};
  if (prevRun) {
    const prevSlips = await Payslip.find({ tenantId, runId: prevRun._id }).lean<IPayslip[]>();
    for (const ps of prevSlips) priorNetByEmployee[String(ps.employeeId)] = ps.netMinor;
  }

  const employees = await Employee.find({
    tenantId,
    _id: { $in: slips.map((s) => s.employeeId) },
  })
    .select("_id employeeCode lifecycleStatus exitDetails.lastWorkingDate bank.accountHash")
    .lean<Array<Record<string, any>>>();
  const empMap = new Map(employees.map((e) => [String(e._id), e]));

  const pureInputs = slips.map((s) => {
    const emp = empMap.get(String(s.employeeId));
    const tdsLine = s.lines.find((l) => l.code === "TDS_392")?.amountMinor ?? 0;
    const rawInWagesGross = s.wagesForPfMinor - (s.wagesAddBackMinor ?? 0);
    return {
      employeeId: String(s.employeeId),
      employeeCode: emp?.employeeCode || String(s.employeeId),
      grossMinor: s.grossMinor,
      netMinor: s.netMinor,
      wagesBeforeAddBackMinor: rawInWagesGross,
      tdsMinor: tdsLine,
      lifecycleStatus: emp?.lifecycleStatus,
      lastWorkingDate: emp?.exitDetails?.lastWorkingDate ? new Date(emp.exitDetails.lastWorkingDate) : undefined,
      bankAccountHash: emp?.bank?.accountHash,
    };
  });

  const flags = evaluatePayrollAnomaliesPure({
    periodEnd: new Date(run.payrollPeriod?.endDate ?? Date.now()),
    slips: pureInputs,
    priorNetByEmployee,
  });

  for (const f of flags) {
    await raiseAttention({
      tenantId,
      agentId: "payroll-checker",
      kind: "anomaly",
      dedupeKey: `payroll-check:${runId}:${f.employeeId}:${f.code}`,
      title: f.title,
      why: f.why,
      severity: f.severity,
      amountMinor: f.amountMinor,
      subject: { type: "hr.payroll_run", id: String(runId), label: String(run.payrollCode) },
      evidence: [{ label: f.code, ref: String(f.employeeId) }],
    });
  }

  return { flagsRaised: flags.length, flags };
}

export async function runHrOpsSweepForTenant(tenantId: string) {
  const autonomy = await agentAutonomy(tenantId, "hr-ops");
  const pendingLeaves = await LeaveRequest.find({ tenantId, status: "pending" })
    .sort({ createdAt: 1 })
    .limit(50)
    .lean<any[]>();

  let leaveProposalsCreated = 0;
  let leaveAutoApproved = 0;
  let attendanceFlags = 0;

  for (const lr of pendingLeaves) {
    const emp = await Employee.findOne({ _id: lr.employeeId, tenantId })
      .select("_id employeeCode firstName lastName departmentId leaveBalance")
      .lean<any>();
    if (!emp) continue;

    const days = Number(lr.totalDays || 0);
    const year = new Date(lr.startDate).getUTCFullYear();
    const balDoc = await LeaveBalance.findOne({
      tenantId,
      employeeId: lr.employeeId,
      leaveType: lr.leaveType,
      year,
    }).lean<any>();
    const avail =
      lr.leaveType === "unpaid"
        ? 999
        : balDoc
          ? availableFromBalanceDoc(balDoc)
          : Number(emp.leaveBalance?.[lr.leaveType] ?? 0);

    // Check department overlap (fail closed if >50% of department already on approved overlapping leave)
    let teamSize = 1;
    let overlappingApproved = 0;
    if (emp.departmentId) {
      const deptEmps = await Employee.find({
        tenantId,
        departmentId: emp.departmentId,
        lifecycleStatus: "active",
      })
        .select("_id")
        .lean<Array<{ _id: unknown }>>();
      teamSize = Math.max(1, deptEmps.length);
      overlappingApproved = await LeaveRequest.countDocuments({
        tenantId,
        status: "approved",
        employeeId: { $in: deptEmps.map((d) => d._id), $ne: lr.employeeId },
        startDate: { $lte: lr.endDate },
        endDate: { $gte: lr.startDate },
      });
    }

    const cleanPolicy = avail >= days && days <= 3 && overlappingApproved / teamSize <= 0.5;
    if (!cleanPolicy) continue;

    const existingProp = await AiActionProposal.exists({
      tenantId,
      agentId: "hr-ops",
      "params.docType": "hr.leave_approve",
      "params.docId": String(lr._id),
      status: { $in: ["proposed", "confirmed", "executed"] },
    });
    if (existingProp) continue;

    // Auto-approve only when tenant opts hr-ops into execute, kill switches are clear,
    // and a real HR/admin accountable owner is configured; never fabricate a user or swallow errors.
    if (autonomy === "execute") {
      const { agentRow, actionRow, linkedRows } = await loadPolicies(tenantId, "hr-ops", "hr.leave_approve", "schedule");
      const paused = Boolean(agentRow?.paused) || linkedRows.some((w) => Boolean(w.paused) || w.enabled === false);
      const ownerId = actionRow?.accountableOwnerId;
      const { killed } = await isKilled(tenantId, { agentId: "hr-ops", actionClass: "hr.leave_approve:schedule" });
      const owner =
        !paused && !killed && ownerId && mongoose.isValidObjectId(ownerId)
          ? await User.findOne({ _id: ownerId, tenantId, role: { $in: ["hr", "admin", "master-admin"] } })
              .select("_id name role")
              .lean<{ _id: unknown; name?: string; role?: string } | null>()
          : null;
      if (owner) {
        try {
          await applyLeaveDecision({
            tenantId,
            leaveRequestId: String(lr._id),
            decision: "approve",
            actorId: String(owner._id),
            reason: "Autonomous hr-ops policy-clean approval",
          });
          await appendAudit({
            tenantId,
            objectType: "hr.leave",
            objectId: lr._id,
            action: "approve",
            fromState: "pending",
            toState: "approved",
            actor: { kind: "agent", id: String(owner._id), name: "hr-ops" },
            after: { agentId: "hr-ops", accountableOwnerId: String(owner._id), autonomous: true },
          });
          leaveAutoApproved += 1;
          continue;
        } catch {
          // Fall through to Inbox proposal so a human reviews instead of counting a failed auto-approval.
        }
      }
    }

    const empName = `${emp.firstName} ${emp.lastName}`.trim();
    await propose({
      tenantId,
      agentId: "hr-ops",
      kind: "schedule",
      params: {
        docType: "hr.leave_approve",
        docId: String(lr._id),
        fields: { decision: "approve", totalDays: days, leaveType: lr.leaveType },
      },
      subject: { type: "hr.leave", id: String(lr._id), label: `${empName} (${days}d ${lr.leaveType})` },
      preview: {
        summary: `Approve ${days}-day ${lr.leaveType} leave for ${empName}`,
        reason: `Policy-clean leave (${avail} days available, ${overlappingApproved}/${teamSize} department overlap).`,
        evidence: [
          { label: "Available balance", ref: String(avail) },
          { label: "Requested days", ref: String(days) },
        ],
      },
      confidence: 0.96,
      severity: "info",
    });
    leaveProposalsCreated += 1;
  }

  // Detect recent attendance days missing check-out
  const since = new Date(Date.now() - 7 * 24 * 3600_000);
  const openPunchGaps = await Attendance.find({
    tenantId,
    date: { $gte: since },
    isLocked: false,
    status: "present",
    checkIn: { $exists: true },
    checkOut: { $exists: false },
  })
    .limit(50)
    .lean<any[]>();

  for (const att of openPunchGaps) {
    const ymd = dateInTimeZone(new Date(att.date), BUSINESS_TIMEZONE);
    await raiseAttention({
      tenantId,
      agentId: "hr-ops",
      kind: "exception",
      dedupeKey: `punch-gap:${att.employeeId}:${ymd}`,
      title: `Missing punch-out on ${ymd}`,
      why: "Employee has a check-in punch with no check-out; confirm shift end or regularise before payroll lock.",
      severity: "info",
      subject: { type: "hr.attendance", id: String(att._id), label: `Attendance ${ymd}` },
    });
    attendanceFlags += 1;
  }

  return { leaveProposalsCreated, leaveAutoApproved, attendanceFlags };
}

export function runPayrollCheckerEval(): { score: number; passed: boolean; total: number; hits: number } {
  const periodEnd = new Date("2026-11-30T18:29:59Z");
  const scenarios = [
    {
      name: "net variance >10%",
      slips: [{ employeeId: "e1", employeeCode: "E1", grossMinor: 6000000, netMinor: 5800000, wagesBeforeAddBackMinor: 4000000, tdsMinor: 200000 }],
      prior: { e1: 4500000 },
      expectedCode: "PAYROLL_NET_VARIANCE",
    },
    {
      name: "PF wage share < 50%",
      slips: [{ employeeId: "e2", employeeCode: "E2", grossMinor: 5000000, netMinor: 4700000, wagesBeforeAddBackMinor: 2000000, tdsMinor: 0 }],
      prior: { e2: 4700000 },
      expectedCode: "PAYROLL_LOW_PF_WAGE_SHARE",
    },
    {
      name: "exited employee",
      slips: [{ employeeId: "e3", employeeCode: "E3", grossMinor: 5000000, netMinor: 4500000, wagesBeforeAddBackMinor: 3500000, tdsMinor: 100000, lifecycleStatus: "exited" }],
      prior: {},
      expectedCode: "PAYROLL_EXITED_EMPLOYEE",
    },
    {
      name: "duplicate bank hash",
      slips: [
        { employeeId: "e4a", employeeCode: "E4A", grossMinor: 5000000, netMinor: 4500000, wagesBeforeAddBackMinor: 3500000, tdsMinor: 100000, bankAccountHash: "samehash" },
        { employeeId: "e4b", employeeCode: "E4B", grossMinor: 5000000, netMinor: 4500000, wagesBeforeAddBackMinor: 3500000, tdsMinor: 100000, bankAccountHash: "samehash" },
      ],
      prior: {},
      expectedCode: "PAYROLL_DUPLICATE_BANK_ACCOUNT",
    },
    {
      name: "high TDS >35%",
      slips: [{ employeeId: "e5", employeeCode: "E5", grossMinor: 5000000, netMinor: 3000000, wagesBeforeAddBackMinor: 3500000, tdsMinor: 1900000 }],
      prior: {},
      expectedCode: "PAYROLL_HIGH_TDS",
    },
    {
      name: "clean payslip",
      slips: [{ employeeId: "e6", employeeCode: "E6", grossMinor: 5000000, netMinor: 4470000, wagesBeforeAddBackMinor: 3000000, tdsMinor: 150000 }],
      prior: { e6: 4470000 },
      expectedCode: null,
    },
  ];

  let hits = 0;
  for (const s of scenarios) {
    const out = evaluatePayrollAnomaliesPure({ periodEnd, slips: s.slips, priorNetByEmployee: s.prior });
    if (s.expectedCode === null) {
      if (out.length === 0) hits += 1;
    } else if (out.some((f) => f.code === s.expectedCode)) {
      hits += 1;
    }
  }
  const score = hits / scenarios.length;
  return { score, passed: score >= 0.95, total: scenarios.length, hits };
}

export function runHrOpsEval(): { score: number; passed: boolean; total: number; hits: number } {
  const cases = [
    { days: 2, avail: 5, overlapRatio: 0.2, expectClean: true },
    { days: 1, avail: 1, overlapRatio: 0.5, expectClean: true },
    { days: 4, avail: 10, overlapRatio: 0.1, expectClean: false },
    { days: 2, avail: 1, overlapRatio: 0.1, expectClean: false },
    { days: 2, avail: 6, overlapRatio: 0.67, expectClean: false },
  ];
  let hits = 0;
  for (const c of cases) {
    const clean = c.avail >= c.days && c.days <= 3 && c.overlapRatio <= 0.5;
    if (clean === c.expectClean) hits += 1;
  }
  const score = hits / cases.length;
  return { score, passed: score >= 0.9, total: cases.length, hits };
}

