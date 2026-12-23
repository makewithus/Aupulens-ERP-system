import crypto from "node:crypto";
import mongoose from "mongoose";
import Payroll from "@/models/hr/Payroll";
import Payslip, { type IPayslip } from "@/models/hr/Payslip";
import Employee from "@/models/hr/Employee";
import { appendAudit } from "@/lib/audit/chain";
import { postEvent } from "@/lib/accounting/postEvent";
import { revealSensitiveString } from "@/lib/hr/employeePrivacy";
import { PayrollEngineError } from "@/lib/hr/payrollEngine";

/**
 * HR-08 (Cross-module 09 pp. 5, 7-8):
 * 1. NEFT / bank payout file generator (masks account by default; authorized full export is hash-chain audited).
 * 2. India statutory returns tied to finalised Payslips: EPF ECR (`#/#`), ESIC contribution statement, PT by state, TDS s.392.
 * 3. Challan remittance posting helper (`hr.statutory.remitted`).
 */

function csvEscape(value: string | number): string {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function exportPayrollBankFile(input: {
  tenantId: string;
  runId: string;
  actor: { id: string; name?: string; role?: string };
  revealAccountNumbers?: boolean;
}) {
  const { tenantId, runId, actor, revealAccountNumbers = false } = input;
  if (!mongoose.isValidObjectId(runId)) {
    throw new PayrollEngineError("RUN_NOT_FOUND", 404, "Payroll run not found.");
  }

  const run = await Payroll.findOne({ _id: runId, tenantId }).lean<any>();
  if (!run) throw new PayrollEngineError("RUN_NOT_FOUND", 404, "Payroll run not found.");
  if (!["approved", "finalised", "paid"].includes(String(run.status))) {
    throw new PayrollEngineError(
      "RUN_NOT_APPROVED",
      409,
      `Bank payout file requires an approved or finalised payroll run (currently "${run.status}").`,
    );
  }

  const slips = await Payslip.find({ tenantId, runId }).sort({ employeeCode: 1 }).lean<IPayslip[]>();
  const empIds = slips.map((s) => s.employeeId);
  const employees = await Employee.find({ tenantId, _id: { $in: empIds } })
    .select("_id employeeCode firstName lastName bank bankDetails")
    .lean<Array<Record<string, any>>>();
  const empMap = new Map(employees.map((e) => [String(e._id), e]));

  const rows: Array<{
    payslipId: string;
    employeeId: string;
    employeeCode: string;
    employeeName: string;
    ifsc: string;
    accountNumberMasked: string;
    accountNumberForBank?: string;
    accountTokenRef: string;
    netMinor: number;
    amountRupees: string;
    narration: string;
  }> = [];

  const queuedIds: mongoose.Types.ObjectId[] = [];
  let totalMinor = 0;

  for (const s of slips) {
    if (s.netMinor <= 0 || s.bankStatus === "hold") continue;
    const emp = empMap.get(String(s.employeeId));
    const empName = [emp?.firstName, emp?.lastName].filter(Boolean).join(" ").trim() || emp?.employeeCode || "Employee";
    const ifsc = emp?.bank?.ifsc || emp?.bankDetails?.ifscCode || "";
    const masked =
      emp?.bank?.maskedAccount ||
      (emp?.bankDetails?.accountNumber ? `****${String(emp.bankDetails.accountNumber).slice(-4)}` : "NO_ACCOUNT");
    const decryptedAccount = revealAccountNumbers
      ? revealSensitiveString(emp?.bank?.accountEnc) || emp?.bankDetails?.accountNumber || undefined
      : undefined;
    const amountRupees = (s.netMinor / 100).toFixed(2);
    const narration = `SAL ${run.payrollCode} ${emp?.employeeCode || ""}`.trim();

    rows.push({
      payslipId: String(s._id),
      employeeId: String(s.employeeId),
      employeeCode: emp?.employeeCode || "",
      employeeName: empName,
      ifsc,
      accountNumberMasked: masked,
      ...(decryptedAccount ? { accountNumberForBank: decryptedAccount } : {}),
      accountTokenRef: emp?.bank?.accountTokenRef || "",
      netMinor: s.netMinor,
      amountRupees,
      narration,
    });
    totalMinor += s.netMinor;
    if (s.bankStatus === "pending") queuedIds.push(s._id as mongoose.Types.ObjectId);
  }

  const batchRef = `NEFT-${run.payrollCode}-${String(run._id).slice(-6).toUpperCase()}`;
  const csvLines = [
    ["BatchRef", "EmployeeCode", "BeneficiaryName", "IFSC", "AccountNumber", "AmountINR", "Narration", "PayslipId"].join(","),
    ...rows.map((r) =>
      [
        batchRef,
        r.employeeCode,
        r.employeeName,
        r.ifsc,
        r.accountNumberForBank || r.accountNumberMasked,
        r.amountRupees,
        r.narration,
        r.payslipId,
      ]
        .map(csvEscape)
        .join(","),
    ),
  ];
  const csv = csvLines.join("\n");
  const checksum = crypto.createHash("sha256").update(csv).digest("hex");

  await Payroll.updateOne({ _id: runId, tenantId }, { $set: { bankFileRef: batchRef } });
  if (queuedIds.length > 0) {
    await Payslip.updateMany({ _id: { $in: queuedIds }, tenantId }, { $set: { bankStatus: "queued" } });
  }

  await appendAudit({
    tenantId,
    objectType: "hr.payroll_run",
    objectId: run._id,
    docNumber: String(run.payrollCode),
    action: "bank_file_exported",
    fromState: String(run.status),
    toState: String(run.status),
    actor: { kind: "user", id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
    after: { batchRef, rowCount: rows.length, totalMinor, revealAccountNumbers, checksum },
  });

  return {
    batchRef,
    payrollCode: String(run.payrollCode),
    totalMinor,
    totalRupees: Number((totalMinor / 100).toFixed(2)),
    count: rows.length,
    checksum,
    rows,
    csv,
  };
}

export type StatutoryReturnType = "ecr" | "esi" | "pt" | "tds";

function lineSum(s: IPayslip, code: string): number {
  let total = 0;
  for (const l of s.lines) {
    if (l.code === code) total += l.amountMinor;
  }
  return total;
}

export async function buildStatutoryReturn(input: {
  tenantId: string;
  type: StatutoryReturnType;
  month?: number;
  year?: number;
  runId?: string;
  stateCode?: string;
}) {
  const { tenantId, type } = input;
  const runFilter: Record<string, unknown> = { tenantId };
  if (input.runId) {
    runFilter._id = input.runId;
  } else {
    if (input.month) runFilter["payrollPeriod.month"] = input.month;
    if (input.year) runFilter["payrollPeriod.year"] = input.year;
    runFilter.status = { $in: ["approved", "finalised", "paid"] };
  }

  const runs = await Payroll.find(runFilter).select("_id payrollCode payrollPeriod status").lean<any[]>();
  const runIds = runs.map((r) => r._id);
  const slips =
    runIds.length > 0
      ? await Payslip.find({ tenantId, runId: { $in: runIds } }).sort({ employeeCode: 1 }).lean<IPayslip[]>()
      : [];

  const empIds = slips.map((s) => s.employeeId);
  const employees =
    empIds.length > 0
      ? await Employee.find({ tenantId, _id: { $in: empIds } })
          .select("_id employeeCode firstName lastName workStateCode ids taxRegime")
          .lean<Array<Record<string, any>>>()
      : [];
  const empMap = new Map(employees.map((e) => [String(e._id), e]));

  if (type === "ecr") {
    let employeePfMinor = 0;
    let employerEpfMinor = 0;
    let employerEpsMinor = 0;
    let edliMinor = 0;
    let adminMinor = 0;

    const rows = slips
      .map((s) => {
        const emp = empMap.get(String(s.employeeId));
        const pfEmp = lineSum(s, "PF_EMP");
        const pfEr = lineSum(s, "PF_ER");
        const epsEr = lineSum(s, "EPS_ER");
        const edli = lineSum(s, "EDLI_ER");
        const admin = lineSum(s, "PF_ADMIN");
        if (pfEmp === 0 && pfEr === 0 && epsEr === 0) return null;

        employeePfMinor += pfEmp;
        employerEpfMinor += pfEr;
        employerEpsMinor += epsEr;
        edliMinor += edli;
        adminMinor += admin;

        const name = [emp?.firstName, emp?.lastName].filter(Boolean).join(" ").trim() || emp?.employeeCode || "Employee";
        const uanMaskedOrDecrypted = revealSensitiveString(emp?.ids?.uanEnc) || emp?.ids?.uanLast4 || "MISSING_UAN";
        const epfWagesRupees = Math.round(s.wagesForPfMinor / 100);
        const epsWagesRupees = Math.min(15000, epfWagesRupees);
        return {
          employeeCode: emp?.employeeCode || "",
          employeeName: name,
          uan: uanMaskedOrDecrypted,
          grossWagesRupees: Math.round(s.grossMinor / 100),
          epfWagesRupees,
          epsWagesRupees,
          edliWagesRupees: epsWagesRupees,
          epfContributionRupees: Math.round(pfEmp / 100),
          epsContributionRupees: Math.round(epsEr / 100),
          epfEpsDiffRupees: Math.round(pfEr / 100),
          ncpDays: s.days?.lop ?? 0,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    // EPFO ECR 2.0 format (`#/#` delimiter)
    const ecrText = rows
      .map((r) =>
        [
          r.uan,
          r.employeeName,
          r.grossWagesRupees,
          r.epfWagesRupees,
          r.epsWagesRupees,
          r.edliWagesRupees,
          r.epfContributionRupees,
          r.epsContributionRupees,
          r.epfEpsDiffRupees,
          r.ncpDays,
          0,
        ].join("#/#"),
      )
      .join("\n");

    return {
      type: "ecr" as const,
      runCount: runs.length,
      employeeCount: rows.length,
      totalsMinor: {
        employeePfMinor,
        employerEpfMinor,
        employerEpsMinor,
        edliMinor,
        adminMinor,
        totalPayableMinor: employeePfMinor + employerEpfMinor + employerEpsMinor + edliMinor + adminMinor,
      },
      rows,
      text: ecrText,
    };
  }

  if (type === "esi") {
    let employeeEsiMinor = 0;
    let employerEsiMinor = 0;
    const rows = slips
      .map((s) => {
        const emp = empMap.get(String(s.employeeId));
        const ee = lineSum(s, "ESI_EMP");
        const er = lineSum(s, "ESI_ER");
        if (ee === 0 && er === 0) return null;
        employeeEsiMinor += ee;
        employerEsiMinor += er;
        const name = [emp?.firstName, emp?.lastName].filter(Boolean).join(" ").trim() || emp?.employeeCode || "Employee";
        const ip = revealSensitiveString(emp?.ids?.esicIpEnc) || emp?.ids?.esicLast4 || "MISSING_IP";
        return {
          employeeCode: emp?.employeeCode || "",
          employeeName: name,
          esicIpNumber: ip,
          payableDays: s.days?.payable ?? 0,
          grossWagesMinor: s.grossMinor,
          employeeContributionMinor: ee,
          employerContributionMinor: er,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    return {
      type: "esi" as const,
      runCount: runs.length,
      employeeCount: rows.length,
      totalsMinor: {
        employeeEsiMinor,
        employerEsiMinor,
        totalPayableMinor: employeeEsiMinor + employerEsiMinor,
      },
      rows,
    };
  }

  if (type === "pt") {
    const byState = new Map<string, { stateCode: string; headcount: number; ptMinor: number; employees: Array<{ employeeCode: string; employeeName: string; ptMinor: number }> }>();
    let totalPtMinor = 0;
    for (const s of slips) {
      const pt = lineSum(s, "PT");
      if (pt === 0) continue;
      const emp = empMap.get(String(s.employeeId));
      const stateCode = (emp?.workStateCode || "DEFAULT").toUpperCase();
      if (input.stateCode && stateCode !== input.stateCode.toUpperCase()) continue;
      totalPtMinor += pt;
      const bucket = byState.get(stateCode) ?? { stateCode, headcount: 0, ptMinor: 0, employees: [] };
      bucket.headcount += 1;
      bucket.ptMinor += pt;
      bucket.employees.push({
        employeeCode: emp?.employeeCode || "",
        employeeName: [emp?.firstName, emp?.lastName].filter(Boolean).join(" ").trim() || emp?.employeeCode || "",
        ptMinor: pt,
      });
      byState.set(stateCode, bucket);
    }

    return {
      type: "pt" as const,
      runCount: runs.length,
      totalsMinor: { totalPtMinor },
      states: Array.from(byState.values()),
    };
  }

  // tds (Section 392 / Form 24Q salary schedule)
  let totalTdsMinor = 0;
  let totalGrossTaxableMinor = 0;
  const rows = slips
    .map((s) => {
      const tds = lineSum(s, "TDS_392");
      const emp = empMap.get(String(s.employeeId));
      totalTdsMinor += tds;
      totalGrossTaxableMinor += s.grossMinor;
      return {
        employeeCode: emp?.employeeCode || "",
        employeeName: [emp?.firstName, emp?.lastName].filter(Boolean).join(" ").trim() || emp?.employeeCode || "",
        panLast4: emp?.ids?.panLast4 || "XXXX",
        taxRegime: emp?.taxRegime || "new",
        grossMinor: s.grossMinor,
        tdsMinor: tds,
      };
    })
    .filter((r) => r.tdsMinor > 0 || r.grossMinor > 0);

  return {
    type: "tds" as const,
    runCount: runs.length,
    employeeCount: rows.length,
    totalsMinor: { totalGrossTaxableMinor, totalTdsMinor },
    rows,
  };
}

export async function remitStatutoryChallan(input: {
  tenantId: string;
  type: StatutoryReturnType;
  periodLabel: string;
  challanRef: string;
  runId?: string;
  items: Array<{ code: string; role: "statutory_payable" | "pf_payable" | "esi_payable" | "pt_payable" | "lwf_payable" | "tds_payable"; amountMinor: number }>;
  bankAccountId?: string;
  paidAt?: Date;
  actor: { id: string; name?: string; role?: string };
}) {
  const positiveItems = input.items.filter((i) => i.amountMinor > 0);
  if (!positiveItems.length) {
    throw new PayrollEngineError("EMPTY_CHALLAN", 422, "At least one positive statutory line item is required.");
  }
  const totalMinor = positiveItems.reduce((s, i) => s + i.amountMinor, 0);

  const posted = await postEvent(
    {
      tenantId: input.tenantId,
      actor: { kind: "user", id: input.actor.id, name: input.actor.name, role: input.actor.role },
    },
    {
      type: "hr.statutory.remitted",
      docId: input.challanRef,
      docNumber: input.challanRef,
      occurredAt: input.paidAt ?? new Date(),
      module: "hr",
      payload: {
        periodLabel: input.periodLabel,
        challanType: input.type,
        total: totalMinor / 100,
        ...(input.bankAccountId ? { bankAccountId: input.bankAccountId } : {}),
        items: positiveItems.map((i) => ({ code: i.code, role: i.role, amount: i.amountMinor / 100 })),
      },
    },
  );

  if (posted.ok === false) {
    throw new PayrollEngineError(posted.code, 422, posted.detail, { errors: posted.errors });
  }

  if (input.runId && mongoose.isValidObjectId(input.runId)) {
    await Payroll.updateOne(
      { _id: input.runId, tenantId: input.tenantId },
      { $set: { statutoryRemittanceJournalId: posted.entryId } },
    );
  }

  return {
    challanRef: input.challanRef,
    journalEntryId: posted.entryId,
    totalMinor,
  };
}

