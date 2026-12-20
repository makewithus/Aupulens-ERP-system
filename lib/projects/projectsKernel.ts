import mongoose, { type ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import Dimension from "@/models/finance/Dimension";
import Employee from "@/models/hr/Employee";
import Payslip from "@/models/hr/Payslip";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Project from "@/models/shared/Project";
import Party from "@/models/shared/Party";
import ProjectMilestone from "@/models/projects/ProjectMilestone";
import ProjectSnapshot from "@/models/projects/ProjectSnapshot";
import ProjectTask from "@/models/projects/ProjectTask";
import Timesheet from "@/models/projects/Timesheet";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { postEvent, type Actor } from "@/lib/accounting/postEvent";
import { resolveRoleAccounts } from "@/lib/accounting/accountRoles";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";

export async function assertProjectsEnabled(tenantId: string, session?: ClientSession | null): Promise<void> {
  if (!(await isKernelModuleEnabled(tenantId, "projects", session))) {
    throw new ProjectsKernelError("MODULE_DISABLED", 403, "Projects kernel module is not enabled for this workspace.");
  }
}

/**
 * PRJ-01..06 & PRJ-09 (Cross-module 12):
 * Project dimension provisioning, timesheet costing from Payroll rate,
 * milestone SalesInvoice billing, Ind AS 115 / AS 7 cost-to-cost POC recognition (GT-PRJ-1),
 * onerous expected-loss provision (GT-PRJ-2), project close, and real portfolio financials.
 */

export class ProjectsKernelError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProjectsKernelError";
  }
}

export async function ensureProjectDimension(tenantId: string, project: any, session: ClientSession | null = null) {
  if (project.dimensionCode && project.dimensionId) {
    return { dimensionCode: String(project.dimensionCode), dimensionId: project.dimensionId };
  }
  const base = String(project.projectCode || project.name || String(project._id))
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .slice(0, 20);
  const code = base.startsWith("PRJ-") ? base : `PRJ-${base}-${String(project._id).slice(-4).toUpperCase()}`;

  const dim = await Dimension.findOneAndUpdate(
    { tenantId, kind: "project", code },
    { $setOnInsert: { tenantId, kind: "project", code, name: String(project.name), active: true } },
    { upsert: true, new: true, session: session ?? undefined },
  ).lean<any>();

  await Project.updateOne(
    { _id: project._id, tenantId },
    { $set: { dimensionCode: dim!.code, dimensionId: dim!._id, ...(project.projectCode ? {} : { projectCode: code }) } },
    { session: session ?? undefined },
  );
  return { dimensionCode: dim!.code, dimensionId: dim!._id };
}

export async function ensureProjectSpecialAccounts(tenantId: string, session: ClientSession | null = null) {
  const ensure = async (code: string, name: string, accountClass: string, accountType: string) => {
    const existing =
      (await Account.findOne({ tenantId, accountClass, isActive: { $ne: false } }).session(session).lean<any>()) ??
      (await Account.findOne({ tenantId, $or: [{ code }, { accountCode: code }] }).session(session).lean<any>());
    if (existing) return existing;
    const [created] = await Account.create(
      [
        {
          tenantId,
          code,
          accountCode: code,
          name,
          accountName: name,
          accountClass,
          account_type: accountType,
          isActive: true,
          status: "active",
          isPosting: true,
        },
      ],
      session ? { session } : undefined,
    );
    return created.toObject ? created.toObject() : created;
  };

  const unbilledAcc = await ensure("115110", "Unbilled Revenue (Contract Asset)", "accrued_income", "asset_current");
  const lossExpenseAcc = await ensure("610530", "Expected Loss on Contracts", "other_expense", "expense");
  const provisionAcc = await ensure("222110", "Onerous Contract Provision", "provision", "liability_non_current");
  return { unbilledAcc, lossExpenseAcc, provisionAcc };
}

export async function resolveEmployeeHourlyRateMinor(
  tenantId: string,
  employeeId: string,
): Promise<number> {
  const latestSlip = await Payslip.findOne({ tenantId, employeeId })
    .sort({ createdAt: -1 })
    .select("grossMinor days")
    .lean<any>();
  if (latestSlip?.grossMinor > 0) {
    const payableDays = Math.max(1, Number(latestSlip.days?.payable || latestSlip.days?.calendar || 22));
    return Math.max(1, Math.round(latestSlip.grossMinor / (payableDays * 8)));
  }
  const emp = await Employee.findOne({ _id: employeeId, tenantId }).select("salary compensation").lean<any>();
  const monthlySalary = Number(emp?.compensation?.monthlyGross ?? emp?.salary?.basic ?? emp?.salary?.gross ?? 0);
  if (monthlySalary > 0) {
    return Math.max(1, Math.round((monthlySalary * 100) / (22 * 8)));
  }
  throw new ProjectsKernelError(
    "EMPLOYEE_COST_RATE_MISSING",
    422,
    "No payslip or salary compensation found to calculate the employee hourly cost rate.",
  );
}

export async function approveAndPostTimesheet(input: {
  tenantId: string;
  timesheetId: string;
  actor: Actor;
  date?: Date | string;
}) {
  if (!mongoose.isValidObjectId(input.timesheetId)) {
    throw new ProjectsKernelError("INVALID_ID", 400, "Invalid timesheetId.");
  }
  const occurredAt = input.date ? new Date(input.date) : new Date();

  const preTs = await Timesheet.findOne({ _id: input.timesheetId, tenantId: input.tenantId }).lean<any>();
  if (!preTs) throw new ProjectsKernelError("NOT_FOUND", 404, "Timesheet not found.");
  if (preTs.journalEntryId) return { timesheet: preTs, journalEntryId: preTs.journalEntryId, deduped: true };
  if (!["submitted", "approved"].includes(String(preTs.state))) {
    throw new ProjectsKernelError(
      "INVALID_STATE",
      409,
      `Timesheet must be submitted or approved before posting (current state: "${preTs.state}").`,
    );
  }
  const tsEmp = await Employee.findOne({ _id: preTs.employeeId, tenantId: input.tenantId }).select("userId").lean<any>();
  if (tsEmp?.userId && String(tsEmp.userId) === String(input.actor.id)) {
    throw new ProjectsKernelError("SOD_VIOLATION", 403, "You cannot approve your own timesheet.");
  }

  const preProject = await Project.findOne({ _id: preTs.projectId, tenantId: input.tenantId }).lean<any>();
  if (!preProject) throw new ProjectsKernelError("PROJECT_NOT_FOUND", 404, "Project not found.");
  const { dimensionCode } = await ensureProjectDimension(input.tenantId, preProject);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const ts = await Timesheet.findOne({ _id: input.timesheetId, tenantId: input.tenantId }).session(session);
    if (!ts) throw new ProjectsKernelError("NOT_FOUND", 404, "Timesheet not found.");
    if (ts.journalEntryId) return { timesheet: ts, journalEntryId: ts.journalEntryId, deduped: true };

    const totalCostMinor = Math.round(Number(ts.totalCostMinor || 0));
    if (totalCostMinor <= 0) {
      throw new ProjectsKernelError("ZERO_COST", 422, "Timesheet totalCostMinor must be positive.");
    }

    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "projects.timesheet.approved",
        docId: String(ts._id),
        occurredAt,
        payload: {
          docNumber: ts.timesheetNumber,
          totalMinor: totalCostMinor,
          dims: { project: dimensionCode, projectId: dimensionCode },
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Timesheet posting failed.");
    }

    ts.state = "posted";
    ts.approvedBy = input.actor.id;
    ts.approvedAt = occurredAt;
    ts.journalEntryId = postRes.entryId as mongoose.Types.ObjectId;
    await ts.save({ session: session ?? undefined });

    await Project.updateOne(
      { _id: ts.projectId, tenantId: input.tenantId },
      { $inc: { costToDateMinor: totalCostMinor } },
      { session: session ?? undefined },
    );

    if (ts.taskId) {
      await ProjectTask.updateOne(
        { _id: ts.taskId, tenantId: input.tenantId },
        { $inc: { loggedHours: ts.totalHours } },
        { session: session ?? undefined },
      );
    }

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "projects.timesheet.approved",
      idempotencyKey: `projects:ts:posted:${ts._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(ts._id),
        documentNumber: ts.timesheetNumber,
        status: "posted",
        journalEntryId: String(postRes.entryId),
        amountMinor: totalCostMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { timesheet: ts, journalEntryId: postRes.entryId, deduped: false };
  });
}

export async function issueMaterialCostToProject(input: {
  tenantId: string;
  projectId: string;
  amountMinor: number;
  refNumber?: string;
  date?: Date | string;
  actor: Actor;
}) {
  const amountMinor = Math.round(Number(input.amountMinor || 0));
  if (amountMinor <= 0) throw new ProjectsKernelError("INVALID_AMOUNT", 422, "amountMinor must be positive.");
  const occurredAt = input.date ? new Date(input.date) : new Date();

  const preProject = await Project.findOne({ _id: input.projectId, tenantId: input.tenantId }).lean<any>();
  if (!preProject) throw new ProjectsKernelError("PROJECT_NOT_FOUND", 404, "Project not found.");
  const { dimensionCode } = await ensureProjectDimension(input.tenantId, preProject);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const docId = new mongoose.Types.ObjectId();
    const docNumber = input.refNumber?.trim() || `PRJ-MAT-${String(docId).slice(-6).toUpperCase()}`;

    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "projects.cost.material_issued",
        docId: String(docId),
        occurredAt,
        payload: {
          docNumber,
          totalMinor: amountMinor,
          dims: { project: dimensionCode, projectId: dimensionCode },
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Material issue posting failed.");
    }

    await Project.updateOne(
      { _id: preProject._id, tenantId: input.tenantId },
      { $inc: { costToDateMinor: amountMinor } },
      { session: session ?? undefined },
    );

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "projects.cost.material_issued",
      idempotencyKey: `projects:mat:${docId}`,
      session,
      payload: {
        version: 1,
        documentId: String(preProject._id),
        documentNumber: docNumber,
        journalEntryId: String(postRes.entryId),
        amountMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { journalEntryId: postRes.entryId, docNumber, amountMinor, dimensionCode };
  });
}

export async function billProjectMilestone(input: {
  tenantId: string;
  milestoneId: string;
  actor: Actor;
  date?: Date | string;
}) {
  if (!mongoose.isValidObjectId(input.milestoneId)) {
    throw new ProjectsKernelError("INVALID_ID", 400, "Invalid milestoneId.");
  }
  const occurredAt = input.date ? new Date(input.date) : new Date();

  const preMs = await ProjectMilestone.findOne({ _id: input.milestoneId, tenantId: input.tenantId }).lean<any>();
  if (!preMs) throw new ProjectsKernelError("NOT_FOUND", 404, "Milestone not found.");
  if (preMs.salesInvoiceId) {
    const existingInv = await SalesInvoice.findOne({ _id: preMs.salesInvoiceId, tenantId: input.tenantId }).lean();
    return { milestone: preMs, invoice: existingInv, deduped: true };
  }

  const project = await Project.findOne({ _id: preMs.projectId, tenantId: input.tenantId }).lean<any>();
  if (!project) throw new ProjectsKernelError("PROJECT_NOT_FOUND", 404, "Project not found.");
  const { dimensionCode } = await ensureProjectDimension(input.tenantId, project);

  const partyId = project.customerPartyId;
  if (!partyId) {
    throw new ProjectsKernelError("CUSTOMER_REQUIRED", 422, "Project must link customerPartyId before billing a milestone.");
  }
  const party = await Party.findOne({ _id: partyId, tenantId: input.tenantId }).lean<any>();
  let customer = await Customer.findOne({ tenantId: input.tenantId, partyId }).lean<any>();
  if (!customer) {
    customer = await Customer.create({
      tenantId: input.tenantId,
      partyId,
      header: { name: party?.legalName || project.name, displayName: party?.displayName || project.name },
      createdBy: mongoose.isValidObjectId(input.actor.id) ? new mongoose.Types.ObjectId(input.actor.id) : new mongoose.Types.ObjectId(),
    });
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const ms = await ProjectMilestone.findOne({ _id: input.milestoneId, tenantId: input.tenantId }).session(session);
    if (!ms) throw new ProjectsKernelError("NOT_FOUND", 404, "Milestone not found.");
    if (ms.salesInvoiceId) {
      const existingInv = await SalesInvoice.findOne({ _id: ms.salesInvoiceId, tenantId: input.tenantId }).session(session).lean();
      return { milestone: ms, invoice: existingInv, deduped: true };
    }

    const baseRupees = Number((ms.amountMinor / 100).toFixed(2));
    const taxRate = Number(ms.taxRate ?? 18);
    const taxRupees = Number(((baseRupees * taxRate) / 100).toFixed(2));
    const totalRupees = Number((baseRupees + taxRupees).toFixed(2));

    const seq = await getNextSequenceAtLeast(input.tenantId, "sales_invoice_project", 1, session ?? undefined);
    const invNumber = `INV-PRJ-${String(seq).padStart(5, "0")}`;

    const [invoice] = await SalesInvoice.create(
      [
        {
          tenantId: input.tenantId,
          number: invNumber,
          customerId: customer._id,
          partyId,
          invoiceDate: occurredAt,
          dueDate: new Date(occurredAt.getTime() + 15 * 86_400_000),
          lineItems: [
            {
              name: `${project.name} — ${ms.title}`,
              qty: 1,
              unitPrice: baseRupees,
              discount: 0,
              discountMode: "amount",
              taxRate,
              taxableValue: baseRupees,
              taxAmount: taxRupees,
              lineTotal: baseRupees,
            },
          ],
          taxableAmount: baseRupees,
          totalAmount: totalRupees,
          taxes: {
            tds: 0,
            tcs: 0,
            gstBreakup: taxRupees > 0 ? [{ label: `IGST ${taxRate}%`, amount: taxRupees }] : [],
          },
          status: SALES_INVOICE_STATUS.SAVED,
          createdBy: mongoose.isValidObjectId(input.actor.id) ? new mongoose.Types.ObjectId(input.actor.id) : undefined,
        },
      ],
      session ? { session } : undefined,
    );

    const roleAccs = await resolveRoleAccounts(input.tenantId, ["default_revenue"], { session });
    const revAcc = roleAccs.get("default_revenue");
    if (!revAcc) {
      throw new ProjectsKernelError("ROLE_MISSING", 422, "Missing default_revenue role account for milestone billing.");
    }

    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "sales.invoice.issued",
        docId: String(invoice._id),
        occurredAt,
        payload: {
          docNumber: invNumber,
          partnerId: String(partyId),
          total: totalRupees,
          tds: { amount: 0 },
          lines: [
            {
              accountId: String(revAcc._id),
              taxable: baseRupees,
              description: `${project.name} — ${ms.title}`,
              dims: { project: dimensionCode, projectId: dimensionCode },
            },
          ],
          taxes: taxRupees > 0 ? [{ kind: "IGST", rate: taxRate, base: baseRupees, amount: taxRupees }] : [],
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Milestone invoice posting failed.");
    }

    await SalesInvoice.updateOne(
      { _id: invoice._id },
      { $push: { journalEntryIds: postRes.entryId } },
      { session: session ?? undefined },
    );

    ms.state = "billed";
    ms.salesInvoiceId = invoice._id as mongoose.Types.ObjectId;
    if (!ms.acceptedAt) ms.acceptedAt = occurredAt;
    await ms.save({ session: session ?? undefined });

    await Project.updateOne(
      { _id: project._id, tenantId: input.tenantId },
      { $inc: { billedToDateMinor: ms.amountMinor } },
      { session: session ?? undefined },
    );

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "projects.milestone.billed",
      idempotencyKey: `projects:milestone:billed:${ms._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(ms._id),
        documentNumber: invNumber,
        status: "billed",
        journalEntryId: String(postRes.entryId),
        amountMinor: ms.amountMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { milestone: ms, invoice, journalEntryId: postRes.entryId, deduped: false };
  });
}

/**
 * PRJ-05 (Ind AS 115 / AS 7, GT-PRJ-1 & GT-PRJ-2):
 * Computes cost-to-cost POC revenue, posts incremental Unbilled Revenue / Reversal vs previously billed + recognised,
 * persists monthly ProjectSnapshot, and checks expected loss on onerous contracts (PRJ-09).
 */
export async function runProjectRevenueRecognition(input: {
  tenantId: string;
  projectId: string;
  periodKey: string;
  actor: Actor;
  asOf?: Date | string;
}) {
  if (!mongoose.isValidObjectId(input.projectId)) {
    throw new ProjectsKernelError("INVALID_ID", 400, "Invalid projectId.");
  }
  const asOf = input.asOf ? new Date(input.asOf) : new Date();

  const preProj = await Project.findOne({ _id: input.projectId, tenantId: input.tenantId }).lean<any>();
  if (!preProj) throw new ProjectsKernelError("NOT_FOUND", 404, "Project not found.");
  const { dimensionCode } = await ensureProjectDimension(input.tenantId, preProj);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const project = await Project.findOne({ _id: input.projectId, tenantId: input.tenantId }).session(session);
    if (!project) throw new ProjectsKernelError("NOT_FOUND", 404, "Project not found.");

    const existingSnap = await ProjectSnapshot.findOne({
      tenantId: input.tenantId,
      projectId: project._id,
      periodKey: input.periodKey,
    })
      .session(session)
      .lean();
    if (existingSnap) return { snapshot: existingSnap, project, deduped: true };

    const { unbilledAcc, lossExpenseAcc, provisionAcc } = await ensureProjectSpecialAccounts(input.tenantId, session);

    const contractValueMinor = Math.max(0, Math.round(Number(project.contractValueMinor || 0)));
    const budgetCostMinor = Math.max(0, Math.round(Number(project.budgetCostMinor || 0)));
    const eacCostMinor = Math.max(1, Math.round(Number(project.eacCostMinor || budgetCostMinor || 1)));
    const costToDateMinor = Math.max(0, Math.round(Number(project.costToDateMinor || 0)));
    const billedToDateMinor = Math.max(0, Math.round(Number(project.billedToDateMinor || 0)));

    const pocRatio = Math.min(1, costToDateMinor / eacCostMinor);
    const pocPercent = Number((pocRatio * 100).toFixed(2));
    const earnedRevenueMinor =
      project.recognitionMethod === "milestone"
        ? billedToDateMinor
        : Math.round((contractValueMinor * costToDateMinor) / eacCostMinor <= contractValueMinor
            ? (contractValueMinor * costToDateMinor) / eacCostMinor
            : contractValueMinor);

    // Cumulative already on P&L = milestone billed + prior net POC accruals/reversals
    const currentUnbilledBalanceMinor = Math.round(Number(project.unbilledRevenueMinor || 0));
    const previouslyRecognisedMinor = billedToDateMinor + currentUnbilledBalanceMinor;
    const deltaRecognisedMinor = earnedRevenueMinor - previouslyRecognisedMinor;

    let journalEntryId: mongoose.Types.ObjectId | undefined;
    if (deltaRecognisedMinor !== 0) {
      const direction = deltaRecognisedMinor > 0 ? "accrual" : "reversal";
      const absDeltaMinor = Math.abs(deltaRecognisedMinor);
      const postRes = await postEvent(
        { tenantId: input.tenantId, actor: input.actor, session },
        {
          type: "projects.revenue.recognised",
          docId: `${String(project._id)}:${input.periodKey}`,
          occurredAt: asOf,
          payload: {
            docNumber: `${dimensionCode}/${input.periodKey}`,
            direction,
            absDeltaMinor,
            unbilledAccountId: String(unbilledAcc._id),
            ...(project.customerPartyId ? { partnerId: String(project.customerPartyId) } : {}),
            dims: { project: dimensionCode, projectId: dimensionCode },
          },
        },
      );
      if (!postRes.ok) {
        const err = postRes as { code?: string; detail?: string };
        throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "POC revenue recognition failed.");
      }
      journalEntryId = postRes.entryId as mongoose.Types.ObjectId;
    }

    const nextUnbilledBalanceMinor = currentUnbilledBalanceMinor + deltaRecognisedMinor;
    const contractAssetMinor = Math.max(0, earnedRevenueMinor - billedToDateMinor);
    const contractLiabilityMinor = Math.max(0, billedToDateMinor - earnedRevenueMinor);
    const marginToDateMinor = earnedRevenueMinor - costToDateMinor;

    // PRJ-09 / GT-PRJ-2: Onerous expected loss provision — both accrues AND unwinds as remaining cost is incurred or EAC improves.
    const onerousLossTotalMinor = eacCostMinor > contractValueMinor ? eacCostMinor - contractValueMinor : 0;
    const lossAlreadyInPnl = Math.max(0, costToDateMinor - earnedRevenueMinor);
    const targetProvisionMinor = Math.max(0, onerousLossTotalMinor - lossAlreadyInPnl);
    const prevProvisionMinor = Math.round(Number(project.onerousProvisionMinor || 0));
    const onerousLossDeltaMinor = targetProvisionMinor - prevProvisionMinor;

    let lossJournalEntryId: mongoose.Types.ObjectId | undefined;
    if (onerousLossDeltaMinor !== 0) {
      const lossRes = await postEvent(
        { tenantId: input.tenantId, actor: input.actor, session },
        {
          type: onerousLossDeltaMinor > 0 ? "projects.loss.provided" : "projects.loss.reversed",
          docId: `${String(project._id)}:loss:${input.periodKey}`,
          occurredAt: asOf,
          payload: {
            docNumber: `${dimensionCode}/LOSS/${input.periodKey}`,
            lossMinor: Math.abs(onerousLossDeltaMinor),
            lossExpenseAccountId: String(lossExpenseAcc._id),
            provisionAccountId: String(provisionAcc._id),
            dims: { project: dimensionCode, projectId: dimensionCode },
          },
        },
      );
      if (!lossRes.ok) {
        const err = lossRes as { code?: string; detail?: string };
        throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Onerous loss posting failed.");
      }
      lossJournalEntryId = lossRes.entryId as mongoose.Types.ObjectId;
    }

    project.recognisedRevenueMinor = earnedRevenueMinor;
    project.unbilledRevenueMinor = nextUnbilledBalanceMinor;
    project.deferredRevenueMinor = contractLiabilityMinor;
    project.onerousProvisionMinor = targetProvisionMinor;
    await project.save({ session: session ?? undefined });

    const [snapshot] = await ProjectSnapshot.create(
      [
        {
          tenantId: input.tenantId,
          projectId: project._id,
          periodKey: input.periodKey,
          asOf,
          contractValueMinor,
          budgetCostMinor,
          eacCostMinor,
          costToDateMinor,
          pocPercent,
          earnedRevenueMinor,
          billedToDateMinor,
          previouslyRecognisedMinor,
          deltaRecognisedMinor,
          contractAssetMinor,
          contractLiabilityMinor,
          marginToDateMinor,
          onerousLossTotalMinor,
          onerousLossDeltaMinor,
          ...(journalEntryId ? { journalEntryId } : {}),
          ...(lossJournalEntryId ? { lossJournalEntryId } : {}),
        },
      ],
      session ? { session } : undefined,
    );

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "projects.revenue.recognised",
      idempotencyKey: `projects:rev:${project._id}:${input.periodKey}`,
      session,
      payload: {
        version: 1,
        documentId: String(project._id),
        documentNumber: dimensionCode,
        ...(journalEntryId ? { journalEntryId: String(journalEntryId) } : {}),
        amountMinor: deltaRecognisedMinor,
        occurredAt: asOf.toISOString(),
      },
    });

    return { snapshot, project, deduped: false };
  });
}

export async function closeProjectAccounting(input: {
  tenantId: string;
  projectId: string;
  actor: Actor;
  asOf?: Date | string;
}) {
  const asOf = input.asOf ? new Date(input.asOf) : new Date();
  const preProj = await Project.findOne({ _id: input.projectId, tenantId: input.tenantId }).lean<any>();
  if (!preProj) throw new ProjectsKernelError("NOT_FOUND", 404, "Project not found.");
  const { dimensionCode } = await ensureProjectDimension(input.tenantId, preProj);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const project = await Project.findOne({ _id: input.projectId, tenantId: input.tenantId }).session(session);
    if (!project) throw new ProjectsKernelError("NOT_FOUND", 404, "Project not found.");
    const { unbilledAcc, lossExpenseAcc, provisionAcc } = await ensureProjectSpecialAccounts(input.tenantId, session);

    // Release any remaining onerous contract provision when closing the project so losses are never double-counted.
    const residualProvisionMinor = Math.round(Number(project.onerousProvisionMinor || 0));
    if (residualProvisionMinor > 0) {
      const revRes = await postEvent(
        { tenantId: input.tenantId, actor: input.actor, session },
        {
          type: "projects.loss.reversed",
          docId: `${String(project._id)}:loss:close`,
          occurredAt: asOf,
          payload: {
            docNumber: `${dimensionCode}/LOSS/CLOSE`,
            lossMinor: residualProvisionMinor,
            lossExpenseAccountId: String(lossExpenseAcc._id),
            provisionAccountId: String(provisionAcc._id),
            dims: { project: dimensionCode, projectId: dimensionCode },
          },
        },
      );
      if (!revRes.ok) {
        const err = revRes as { code?: string; detail?: string };
        throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Onerous provision release failed.");
      }
    }

    const netUnbilled = Math.round(Number(project.unbilledRevenueMinor || 0));
    let journalEntryId: mongoose.Types.ObjectId | undefined;
    if (netUnbilled !== 0) {
      const direction = netUnbilled > 0 ? "clear_asset" : "clear_liability";
      const res = await postEvent(
        { tenantId: input.tenantId, actor: input.actor, session },
        {
          type: "projects.project.closed",
          docId: `${String(project._id)}:close`,
          occurredAt: asOf,
          payload: {
            docNumber: `${dimensionCode}/CLOSE`,
            direction,
            absResidualMinor: Math.abs(netUnbilled),
            unbilledAccountId: String(unbilledAcc._id),
            ...(project.customerPartyId ? { partnerId: String(project.customerPartyId) } : {}),
            dims: { project: dimensionCode, projectId: dimensionCode },
          },
        },
      );
      if (!res.ok) {
        const err = res as { code?: string; detail?: string };
        throw new ProjectsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Project close posting failed.");
      }
      journalEntryId = res.entryId as mongoose.Types.ObjectId;
    }

    project.unbilledRevenueMinor = 0;
    project.deferredRevenueMinor = 0;
    project.onerousProvisionMinor = 0;
    project.status = "completed";
    project.progress = 100;
    await project.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "projects.project.closed",
      idempotencyKey: `projects:close:${project._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(project._id),
        documentNumber: dimensionCode,
        status: "completed",
        ...(journalEntryId ? { journalEntryId: String(journalEntryId) } : {}),
        amountMinor: netUnbilled,
        occurredAt: asOf.toISOString(),
      },
    });

    return { project, journalEntryId };
  });
}

export async function getProjectPortfolio(tenantId: string) {
  const projects = await Project.find({ tenantId }).sort({ updatedAt: -1 }).lean<any[]>();
  const rows = projects.map((p) => {
    const budgetCostMinor = Math.round(Number(p.budgetCostMinor || 0));
    const eacCostMinor = Math.round(Number(p.eacCostMinor || budgetCostMinor || 0));
    const costToDateMinor = Math.round(Number(p.costToDateMinor || 0));
    const contractValueMinor = Math.round(Number(p.contractValueMinor || 0));
    const recognisedRevenueMinor = Math.round(Number(p.recognisedRevenueMinor || 0));
    const billedToDateMinor = Math.round(Number(p.billedToDateMinor || 0));
    const marginToDateMinor = recognisedRevenueMinor - costToDateMinor;
    const burnPercent = budgetCostMinor > 0 ? Number(((costToDateMinor / budgetCostMinor) * 100).toFixed(2)) : null;
    const marginPercent = recognisedRevenueMinor > 0 ? Number(((marginToDateMinor / recognisedRevenueMinor) * 100).toFixed(2)) : null;
    return {
      _id: p._id,
      name: p.name,
      status: p.status,
      contractType: p.contractType ?? "internal",
      dimensionCode: p.dimensionCode ?? null,
      contractValueMinor,
      budgetCostMinor,
      eacCostMinor,
      costToDateMinor,
      billedToDateMinor,
      recognisedRevenueMinor,
      unbilledRevenueMinor: Math.round(Number(p.unbilledRevenueMinor || 0)),
      marginToDateMinor,
      burnPercent,
      marginPercent,
      losingMoney: marginToDateMinor < 0 || eacCostMinor > contractValueMinor && contractValueMinor > 0,
    };
  });
  return {
    projects: rows,
    totals: {
      count: rows.length,
      contractValueMinor: rows.reduce((s, r) => s + r.contractValueMinor, 0),
      costToDateMinor: rows.reduce((s, r) => s + r.costToDateMinor, 0),
      recognisedRevenueMinor: rows.reduce((s, r) => s + r.recognisedRevenueMinor, 0),
      marginToDateMinor: rows.reduce((s, r) => s + r.marginToDateMinor, 0),
      losingCount: rows.filter((r) => r.losingMoney).length,
    },
  };
}
