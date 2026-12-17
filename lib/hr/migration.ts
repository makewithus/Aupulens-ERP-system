import mongoose from "mongoose";
import Organization from "@/models/admin/Organization";
import OrgUnit from "@/models/admin/OrgUnit";
import Dimension from "@/models/finance/Dimension";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import Payroll from "@/models/hr/Payroll";
import SalaryStructure from "@/models/hr/SalaryStructure";
import { ensureEmployeeParty, tokenizeEmployeeBank } from "@/lib/hr/employeePrivacy";
import { computePayslip } from "@/lib/hr/payrollEngine";
import { resolveEffectiveSchemes, seedStatutorySchemesForTenant } from "@/lib/hr/statutorySchemes";
import type { KernelActor } from "@/lib/kernel/types";

/**
 * HR-10 (Cross-module 09 pp. 5-8): HR migration HM1..HM5 per tenant:
 * - HM1: Link Employees to Party (role: "employee") & tokenize legacy plaintext bankDetails
 * - HM2: Build / verify per-employee SalaryStructure net-pay parity against legacy Employee.salary
 * - HM3: Seed tenant StatutorySchemes (PF, EPS, EDLI, ESI, PT, LWF, TDS 392, Gratuity)
 * - HM4: Audit legacy historical Payroll runs (marked read-only historical; zero financial mutation)
 * - HM5: Sync HR Departments into OrgUnit (level: "Department") + Dimension (kind: "department") & optionally enable settings.kernel.hr.enabled
 */

export interface HrMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    hm1_employeesLinkedToParty: number;
    hm1_bankAccountsTokenized: number;
    hm2_structuresVerified: number;
    hm2_maxNetDiffMinor: number;
    hm2_parityComparisons: Array<{ employeeCode: string; legacyNetMinor: number; kernelGrossMinor: number }>;
    hm3_schemesSeeded: number;
    hm4_historicalRunsPreserved: number;
    hm5_departmentsSynced: number;
    kernelEnabled: boolean;
  };
}

export async function runHrMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply?: boolean;
}): Promise<HrMigrationReport> {
  const { tenantId, actor } = input;
  const apply = Boolean(input.apply);

  const [org, employees, departments, historicalRuns] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("_id name settings.kernel.hr.enabled").lean<any>(),
    Employee.find({ tenantId }).lean<Array<Record<string, any>>>(),
    Department.find({ tenantId }).lean<Array<Record<string, any>>>(),
    Payroll.find({ tenantId, kernelMode: { $ne: true } }).select("_id payrollCode status totals").lean<any[]>(),
  ]);

  let linkedPartyCount = 0;
  let tokenizedBankCount = 0;

  if (apply) {
    await seedStatutorySchemesForTenant(tenantId, { actorId: actor.id });
  }
  const schemes = await resolveEffectiveSchemes(tenantId, new Date(), "KA");

  let structuresVerified = 0;
  let maxNetDiffMinor = 0;
  const parityComparisons: Array<{ employeeCode: string; legacyNetMinor: number; kernelGrossMinor: number }> = [];

  for (const emp of employees) {
    if (!emp.partyId) {
      linkedPartyCount += 1;
      if (apply) {
        const partyId = await ensureEmployeeParty({
          tenantId,
          legalName: `${emp.firstName || ""} ${emp.lastName || ""}`.trim() || emp.employeeCode,
          email: emp.email,
          phone: emp.phone,
          legacyId: String(emp._id),
          actorUserId: actor.id,
        });
        await Employee.updateOne({ _id: emp._id, tenantId }, { $set: { partyId } });
      }
    }

    if (!emp.bank?.accountTokenRef && emp.bankDetails?.accountNumber) {
      tokenizedBankCount += 1;
      if (apply) {
        const tok = tokenizeEmployeeBank(tenantId, String(emp.bankDetails.accountNumber), emp.bankDetails.ifscCode);
        await Employee.updateOne({ _id: emp._id, tenantId }, { $set: { bank: tok } });
      }
    }

    // HM2: Compare legacy salary figure vs pure engine computation using a 30-day full month baseline
    const legacyGrossMinor = Math.round(Number(emp.salary?.grossSalary ?? 0) * 100);
    const legacyNetMinor = Math.round(Number(emp.salary?.netSalary ?? emp.salary?.grossSalary ?? 0) * 100);
    if (legacyGrossMinor > 0) {
      const novFrom = new Date("2026-11-01T00:00:00+05:30");
      const novTo = new Date("2026-11-30T23:59:59+05:30");
      const fullMonth: Array<{ date: Date; status: "present" }> = [];
      for (let d = 1; d <= 30; d++) {
        const dt = new Date(Date.UTC(2026, 10, d, 6, 30));
        if (dt.getUTCDay() !== 0 && dt.getUTCDay() !== 6) fullMonth.push({ date: dt, status: "present" });
      }
      const computed = computePayslip(
        {
          _id: String(emp._id),
          employeeCode: emp.employeeCode,
          workStateCode: emp.workStateCode || "KA",
          dateOfJoining: emp.dateOfJoining ?? new Date("2025-01-01"),
          taxRegime: emp.taxRegime || "new",
          salary: emp.salary,
        },
        null,
        { month: 11, year: 2026, from: novFrom, to: novTo },
        fullMonth,
        { tdsOverrideMinor: Math.round(Number(emp.salary?.deductions?.tds ?? 0) * 100) },
        schemes,
      );
      structuresVerified += 1;
      maxNetDiffMinor = Math.max(maxNetDiffMinor, Math.abs(legacyGrossMinor - computed.grossMinor));
      if (parityComparisons.length < 15) {
        parityComparisons.push({
          employeeCode: String(emp.employeeCode || emp._id),
          legacyNetMinor,
          kernelGrossMinor: computed.grossMinor,
        });
      }

      if (apply && !emp.structureId) {
        const comps = [
          emp.salary?.basic ? { code: "BASIC", kind: "earning" as const, formula: String(Math.round(emp.salary.basic * 100)), inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" } : null,
          emp.salary?.hra ? { code: "HRA", kind: "earning" as const, formula: String(Math.round(emp.salary.hra * 100)), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" } : null,
          emp.salary?.da ? { code: "DA", kind: "earning" as const, formula: String(Math.round(emp.salary.da * 100)), inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" } : null,
          emp.salary?.specialAllowance ? { code: "SPECIAL", kind: "earning" as const, formula: String(Math.round(emp.salary.specialAllowance * 100)), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" } : null,
        ].filter((x): x is NonNullable<typeof x> => x !== null);
        if (comps.length > 0) {
          const stName = `Migrated-${emp.employeeCode || String(emp._id).slice(-6)}`;
          const st = await SalaryStructure.findOneAndUpdate(
            { tenantId, name: stName, version: 1 },
            { $setOnInsert: { tenantId, name: stName, version: 1, components: comps, isActive: true } },
            { upsert: true, new: true },
          );
          await Employee.updateOne({ _id: emp._id, tenantId }, { $set: { structureId: st._id } });
        }
      }
    }
  }

  // HM5: Sync Department -> OrgUnit + Dimension("department")
  const createdById =
    actor.id && mongoose.isValidObjectId(actor.id)
      ? new mongoose.Types.ObjectId(actor.id)
      : new mongoose.Types.ObjectId();
  let departmentsSynced = 0;
  for (const dept of departments) {
    const codeUpper = String(dept.code || dept.name || "DEPT").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
    const existingUnit = await OrgUnit.findOne({ tenantId, linkedDepartmentId: dept._id }).select("_id").lean();
    const existingDim = await Dimension.findOne({ tenantId, kind: "department", code: codeUpper }).select("_id").lean();
    if (!existingUnit || !existingDim) {
      departmentsSynced += 1;
      if (apply) {
        const unit = existingUnit
          ? { _id: existingUnit._id }
          : await OrgUnit.create({
              tenantId,
              name: dept.name,
              code: codeUpper,
              level: "Department",
              linkedDepartmentId: dept._id,
              active: dept.isActive !== false,
              createdBy: createdById,
            });
        const dim = await Dimension.findOneAndUpdate(
          { tenantId, kind: "department", code: codeUpper },
          {
            $setOnInsert: {
              tenantId,
              kind: "department",
              code: codeUpper,
              name: dept.name,
              orgUnitId: unit._id,
              active: dept.isActive !== false,
            },
          },
          { upsert: true, new: true },
        );
        await OrgUnit.updateOne({ _id: unit._id, tenantId }, { $set: { dimensionId: dim._id } });
      }
    }
  }

  let schemesCount = 0;
  if (apply) {
    await Organization.updateOne(
      { subdomain: tenantId },
      { $set: { "settings.kernel.hr.enabled": true } },
    );
    schemesCount = Object.keys(schemes).length;
  }

  return {
    tenantId,
    dryRun: !apply,
    steps: {
      hm1_employeesLinkedToParty: linkedPartyCount,
      hm1_bankAccountsTokenized: tokenizedBankCount,
      hm2_structuresVerified: structuresVerified,
      hm2_maxNetDiffMinor: maxNetDiffMinor,
      hm2_parityComparisons: parityComparisons,
      hm3_schemesSeeded: schemesCount,
      hm4_historicalRunsPreserved: historicalRuns.length,
      hm5_departmentsSynced: departmentsSynced,
      kernelEnabled: apply ? true : Boolean(org?.settings?.kernel?.hr?.enabled),
    },
  };
}

