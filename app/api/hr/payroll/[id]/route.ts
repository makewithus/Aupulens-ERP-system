import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Payroll from "@/models/hr/Payroll";
import Employee from "@/models/hr/Employee";
import Attendance from "@/models/hr/Attendance";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";
import { createPostedJournalEntry, markJournalsPosted, PostingRuleError, type PostingTx } from "@/lib/accounting/posting";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { enqueueModuleEvent, toMinor } from "@/lib/events/outbox";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
// ACC-08: payroll asks for account roles and never creates accounts (Acc-5100 and C-36 rules live in accountRoles.ts).
import { AccountRoleError, getRoleAccounts } from "@/lib/accounting/accountRoles";

const PAYROLL_EVENT = { approved: "hr.payroll.approved", disbursed: "hr.payroll.disbursed", posted_to_gl: "hr.payroll.posted" } as const;

/** 403 when today's journal date is in a locked Accountant (or all) period; null when posting may proceed. */
async function payrollLockRefusal(tenantId: string) {
  try {
    await assertTransactionNotLocked(tenantId, "accountant", new Date());
    return null;
  } catch (lockError) {
    if (lockError instanceof TransactionLockError) return NextResponse.json({ error: lockError.message }, { status: 403 });
    throw lockError;
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    const payroll = await Payroll.findOne({ _id: id, tenantId })
      .populate("departmentId", "name code")
      .populate("approvedBy", "name")
      .populate("computedBy", "name")
      .populate("chatter.authorId", "name")
      .lean();

    if (!payroll) {
      return NextResponse.json(
        { error: "Payroll not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ payroll });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    const body = await req.json();
    await connectDB();

    const payroll = await Payroll.findOne({ _id: id, tenantId });
    if (!payroll) {
      return NextResponse.json(
        { error: "Payroll not found" },
        { status: 404 },
      );
    }

    const validTransitions: Record<string, string[]> = {
      draft: ["attendance_locked", "cancelled"],
      attendance_locked: ["computed", "cancelled"],
      computed: ["reviewed", "cancelled"],
      reviewed: ["approved", "rejected"],
      approved: ["disbursed"],
      disbursed: ["posted_to_gl"],
      posted_to_gl: [],
      rejected: ["draft"],
      cancelled: [],
    };

    // EVT-06 (D32): approve, disburse and post-to-GL run their journal step inside the save's transaction.
    let posting: ((tx: PostingTx | null) => Promise<{ journalEntryId?: unknown; amountMinor?: number }>) | null = null;
    let postingError: (err: any) => NextResponse | null = () => null;
    const previousStatus = payroll.status;

    // Handle status transitions
    if (body.status && body.status !== payroll.status) {
      const allowed = validTransitions[payroll.status] || [];
      if (!allowed.includes(body.status)) {
        return NextResponse.json(
          {
            error: `Cannot transition from ${payroll.status} to ${body.status}`,
          },
          { status: 400 },
        );
      }

      // ── LOCK ATTENDANCE ──
      if (body.status === "attendance_locked") {
        payroll.attendanceLockedAt = new Date();
        payroll.attendanceLockedBy = session.user.id as any;

        // Lock attendance records for the payroll period
        await Attendance.updateMany(
          {
            tenantId,
            date: {
              $gte: payroll.payrollPeriod.startDate,
              $lte: payroll.payrollPeriod.endDate,
            },
            isLocked: false,
          },
          {
            $set: {
              isLocked: true,
              lockedBy: session.user.id,
              lockedAt: new Date(),
            },
          },
        );
      }

      // ── COMPUTE PAYROLL ──
      if (body.status === "computed") {
        const employeeQuery: any = {
          tenantId,
          lifecycleStatus: "active",
        };
        if (payroll.departmentId) {
          employeeQuery.departmentId = payroll.departmentId;
        }

        const employees = await Employee.find(employeeQuery).lean();
        const lineItems: any[] = [];
        let totalGross = 0;
        let totalDeductions = 0;
        let totalNet = 0;
        let totalOvertime = 0;
        let totalLOP = 0;

        // Batch-fetch all attendance records for the period in one query
        const empIds = employees.map((e) => e._id);
        const allAttendance = await Attendance.find({
          tenantId,
          employeeId: { $in: empIds },
          date: {
            $gte: payroll.payrollPeriod.startDate,
            $lte: payroll.payrollPeriod.endDate,
          },
        }).lean();

        // Group by employeeId string for O(1) lookup
        const attendanceByEmp = new Map<string, typeof allAttendance>();
        for (const rec of allAttendance) {
          const key = String(rec.employeeId);
          if (!attendanceByEmp.has(key)) attendanceByEmp.set(key, []);
          attendanceByEmp.get(key)!.push(rec);
        }

        for (const emp of employees) {
          const attendance = attendanceByEmp.get(String(emp._id)) ?? [];

          const totalWorkingDays = 26; // standard working days
          // Paid days: present, on-leave, holidays and weekly offs count in
          // full; half-days count 0.5. If no attendance was recorded at all for
          // this employee in the period, attendance simply isn't being tracked —
          // pay the full month instead of prorating to zero (which is why
          // gross/net used to collapse from the draft figure to Rs 0 the moment
          // the run reached "Compute").
          const halfDays = attendance.filter((a) => a.status === "half-day").length;
          const fullDays = attendance.filter(
            (a) =>
              a.status === "present" ||
              a.status === "on-leave" ||
              a.status === "holiday" ||
              a.status === "week-off",
          ).length;
          const daysWorked =
            attendance.length === 0
              ? totalWorkingDays
              : Math.min(totalWorkingDays, fullDays + halfDays * 0.5);
          const daysAbsent = totalWorkingDays - daysWorked;
          const overtime = attendance.reduce(
            (sum, a) => sum + (a.overtime || 0),
            0,
          );

          const sal = emp.salary || {
            basic: 0,
            hra: 0,
            da: 0,
            specialAllowance: 0,
            grossSalary: 0,
            deductions: {
              pf: 0,
              esi: 0,
              professionalTax: 0,
              tds: 0,
              otherDeductions: 0,
            },
            netSalary: 0,
          };

          // Pro-rate all salary components by days-worked ratio
          // LOP is informational (the un-earned share), not double-deducted
          const ratio = totalWorkingDays > 0 ? daysWorked / totalWorkingDays : 0;
          const basic = Math.round((sal.basic || 0) * ratio);
          const hra = Math.round((sal.hra || 0) * ratio);
          const da = Math.round((sal.da || 0) * ratio);
          const specialAllowance = Math.round((sal.specialAllowance || 0) * ratio);
          const fullGross = (sal.basic || 0) + (sal.hra || 0) + (sal.da || 0) + (sal.specialAllowance || 0);
          const grossSalary = basic + hra + da + specialAllowance;
          const lossOfPay = fullGross - grossSalary; // informational

          const deductions = (sal.deductions as any) || {};
          // Deductions can never exceed what the employee actually earned this
          // period: with no attendance (gross 0) the flat professional tax used
          // to be charged anyway, producing negative net pay (e.g. Rs -200).
          let room = grossSalary;
          const take = (amount: number) => {
            const v = Math.max(0, Math.min(Math.round(amount) || 0, room));
            room -= v;
            return v;
          };
          const pf = take((deductions.pf || 0) * ratio);
          const esi = take((deductions.esi || 0) * ratio);
          const tds = take((deductions.tds || 0) * ratio);
          const otherDeductions = take((deductions.otherDeductions || 0) * ratio);
          const professionalTax = take(deductions.professionalTax || 0); // flat, not pro-rated
          const totalDed = pf + esi + professionalTax + tds + otherDeductions;

          const overtimeRate = (sal.basic || 0) / totalWorkingDays / 8;
          const overtimeAmount = Math.round(overtime * overtimeRate * 1.5);
          const netSalary = grossSalary - totalDed + overtimeAmount;

          lineItems.push({
            employeeId: emp._id,
            employeeCode: emp.employeeCode || "",
            employeeName: [emp.firstName, emp.lastName].filter(Boolean).join(" ") || emp.employeeCode || String(emp._id),
            basic,
            hra,
            da,
            specialAllowance,
            grossSalary,
            deductions: {
              pf,
              esi,
              professionalTax,
              tds,
              otherDeductions,
              totalDeductions: totalDed,
            },
            netSalary,
            daysWorked,
            daysAbsent,
            overtime,
            overtimeAmount,
            lossOfPay,
          });

          totalGross += grossSalary;
          totalDeductions += totalDed;
          totalNet += netSalary;
          totalOvertime += overtimeAmount;
          totalLOP += lossOfPay;
        }

        payroll.set('lineItems', lineItems);
        payroll.markModified('lineItems');
        payroll.totals = {
          totalGross,
          totalDeductions,
          totalNet,
          totalOvertime,
          totalLOP,
          currency: "INR",
        };
        payroll.computedAt = new Date();
        payroll.computedBy = session.user.id as any;
      }

      // ── REVIEWED ──
      if (body.status === "reviewed") {
        payroll.reviewedAt = new Date();
        payroll.reviewedBy = session.user.id as any;
      }

      // ── APPROVED ──
      if (body.status === "approved") {
        // C-20 / D-10: the salary accrual journal below is dated today and follows the Accountant lock. Checked before
        // any account or journal is written; on refusal the payroll keeps its current status.
        const refused = await payrollLockRefusal(tenantId);
        if (refused) return refused;
        payroll.approvedAt = new Date();
        payroll.approvedBy = session.user.id as any;

        // ── ACCOUNTING: Dr Salary Expense, Cr Salary Payable ──
        posting = async (tx) => {
          const { salary_expense: salaryExpenseAccount, salary_payable: salaryPayableAccount } =
            await getRoleAccounts(tenantId, ["salary_expense", "salary_payable"], { session: tx?.session });

          const journalEntry = await createPostedJournalEntry({
            tenantId,
            origin: "payroll",
            payrollRunId: payroll._id, // §67.10 D2: the run stands in for the employee on Salaries payable
            header: {
              name: `JE-PAYROLL-${payroll.payrollCode}`,
              date: new Date(),
              ref: payroll.payrollCode,
              journalType: "general",
            },
            voucherType: VOUCHER_TYPE.JOURNAL,
            lineIds: [
              {
                accountId: salaryExpenseAccount._id,
                label: `Salary Expense - ${payroll.payrollCode}`,
                debit: payroll.totals.totalGross,
                credit: 0,
              },
              {
                accountId: salaryPayableAccount._id,
                label: `Salary Payable - ${payroll.payrollCode}`,
                debit: 0,
                credit: payroll.totals.totalGross,
              },
            ],
            totals: {
              amountUntaxed: payroll.totals.totalGross,
              amountTax: 0,
              amountTotal: payroll.totals.totalGross,
            },
            createdBy: session.user.id,
          }, tx);

          payroll.salaryExpenseJournalId = journalEntry._id as any;
          return { journalEntryId: journalEntry._id, amountMinor: toMinor(payroll.totals.totalGross) };
        };
        postingError = (err) => {
          console.error("Payroll JE creation error:", err);
          if (err instanceof AccountRoleError) {
            return NextResponse.json(
              { error: `Payroll accounting failed: ${err.message}`, code: err.code, role: err.role },
              { status: err.status },
            );
          }
          return NextResponse.json(
            { error: `Payroll accounting failed: ${err.message}` },
            { status: 400 },
          );
        };
      }

      // ── DISBURSED ──
      if (body.status === "disbursed") {
        // C-20 / D-10: the disbursement journal below is dated today and follows the Accountant lock.
        const refused = await payrollLockRefusal(tenantId);
        if (refused) return refused;
        payroll.disbursedAt = new Date();
        payroll.disbursedBy = session.user.id as any;
        payroll.disbursementRef = body.disbursementRef || "";

        // ── ACCOUNTING: Dr Salary Payable, Cr Bank ──
        posting = async (tx) => {
          const { salary_payable: salaryPayableAccount, bank: bankAccount } =
            await getRoleAccounts(tenantId, ["salary_payable", "bank"], { session: tx?.session });

          const disbursementJE = await createPostedJournalEntry({
            tenantId,
            origin: "payroll",
            payrollRunId: payroll._id, // §67.10 D2: the run stands in for the employee on Salaries payable
            header: {
              name: `JE-DISB-${payroll.payrollCode}`,
              date: new Date(),
              ref: payroll.payrollCode,
              journalType: "bank",
            },
            voucherType: VOUCHER_TYPE.PAYMENT,
            lineIds: [
              {
                accountId: salaryPayableAccount._id,
                label: `Salary Payable Settlement - ${payroll.payrollCode}`,
                debit: payroll.totals.totalNet,
                credit: 0,
              },
              {
                accountId: bankAccount._id,
                label: `Bank Payment - ${payroll.payrollCode}`,
                debit: 0,
                credit: payroll.totals.totalNet,
              },
            ],
            totals: {
              amountUntaxed: payroll.totals.totalNet,
              amountTax: 0,
              amountTotal: payroll.totals.totalNet,
            },
            createdBy: session.user.id,
          }, tx);

          payroll.disbursementJournalId = disbursementJE._id as any;
          return { journalEntryId: disbursementJE._id, amountMinor: toMinor(payroll.totals.totalNet) };
        };
        postingError = (err) => {
          console.error("Disbursement JE creation error:", err);
          if (err instanceof AccountRoleError) {
            return NextResponse.json(
              { error: `Payroll disbursement accounting failed: ${err.message}`, code: err.code, role: err.role },
              { status: err.status },
            );
          }
          return NextResponse.json(
            { error: `Payroll disbursement accounting failed: ${err.message}` },
            { status: 400 },
          );
        };
      }

      // ── POSTED TO GL ──
      if (body.status === "posted_to_gl") {
        // Mark the journal entries as posted (status and voucherStatus) through the posting guard (ACC-05, AT-19)
        posting = async (tx) => {
          await markJournalsPosted(tenantId, [payroll.salaryExpenseJournalId, payroll.disbursementJournalId], tx);
          return {};
        };
        postingError = (err) => {
          if (err instanceof PostingRuleError) return NextResponse.json(err.body, { status: err.status });
          if (err instanceof FiscalYearClosedError) return NextResponse.json(err.body, { status: err.status });
          return null;
        };
      }

      payroll.status = body.status;
    }

    // Handle notes update
    if (body.notes !== undefined) {
      payroll.notes = body.notes;
    }

    if (!posting) {
      if (body.status && body.status !== previousStatus) {
        const setFields: Record<string, any> = { status: body.status };
        for (const path of payroll.modifiedPaths?.() ?? []) {
          setFields[path] = payroll.get(path);
        }
        const updated = await Payroll.findOneAndUpdate(
          { _id: payroll._id, tenantId, status: previousStatus },
          { $set: setFields },
          { new: true },
        );
        if (!updated) {
          return NextResponse.json(
            { error: `Payroll run ${payroll.payrollCode} status already changed from ${previousStatus}.` },
            { status: 409 },
          );
        }
        return NextResponse.json({ success: true, payroll: updated });
      }
      await payroll.save();
      return NextResponse.json({ success: true, payroll });
    }

    // EVT-06 (D32) + F28: claim the stage atomically on { _id, tenantId, status: previousStatus } inside the transaction
    // so concurrent approve/disburse racers return 409 instead of posting duplicate journals.
    const eventKey = PAYROLL_EVENT[body.status as keyof typeof PAYROLL_EVENT];
    const dirtyPaths: string[] = payroll.modifiedPaths?.() ?? [];
    const claimFields: Record<string, any> = {};
    for (const path of dirtyPaths) {
      claimFields[path] = payroll.get(path);
    }
    claimFields.status = body.status;

    let stage = "claim";
    let savedPayroll: any = null;
    try {
      await runFinancialTransaction(async (tx) => {
        const session = tx?.session ?? null;
        stage = "claim";
        const claimed = await Payroll.findOneAndUpdate(
          { _id: payroll._id, tenantId, status: previousStatus },
          { $set: claimFields },
          { new: true, session: session ?? undefined },
        );
        if (!claimed) {
          throw new FinancialTransactionError(
            `Payroll run ${payroll.payrollCode} status already changed from ${previousStatus}.`,
            409,
          );
        }

        stage = "posting";
        let posted: { journalEntryId?: unknown; amountMinor?: number };
        try {
          posted = await posting!(tx);
        } catch (postErr) {
          if (!tx) {
            await Payroll.updateOne({ _id: payroll._id, tenantId }, { $set: { status: previousStatus } });
          }
          throw postErr;
        }

        const postRefs: Record<string, unknown> = {};
        if (body.status === "approved" && payroll.salaryExpenseJournalId) {
          postRefs.salaryExpenseJournalId = payroll.salaryExpenseJournalId;
        }
        if (body.status === "disbursed" && payroll.disbursementJournalId) {
          postRefs.disbursementJournalId = payroll.disbursementJournalId;
        }
        stage = "save";
        if (Object.keys(postRefs).length) {
          savedPayroll = await Payroll.findOneAndUpdate(
            { _id: payroll._id, tenantId },
            { $set: postRefs },
            { new: true, session: session ?? undefined },
          );
        } else {
          savedPayroll = claimed;
        }
        await enqueueModuleEvent(tenantId, eventKey, payroll._id, {
          documentId: payroll._id, documentNumber: payroll.payrollCode, status: body.status, previousStatus, ...posted,
        }, session);
      });
    } catch (err: any) {
      if (err instanceof FinancialTransactionError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      const refused = stage === "posting" ? postingError(err) : null;
      if (refused) return refused;
      throw err;
    }

    return NextResponse.json({ success: true, payroll: savedPayroll ?? payroll });
  } catch (error: any) {
    console.error("Payroll Update Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    const payroll = await Payroll.findOne({ _id: id, tenantId });
    if (!payroll) {
      return NextResponse.json(
        { error: "Payroll not found" },
        { status: 404 },
      );
    }

    if (
      payroll.status !== "draft" &&
      payroll.status !== "cancelled" &&
      payroll.status !== "rejected"
    ) {
      return NextResponse.json(
        { error: "Only draft, cancelled, or rejected payrolls can be deleted" },
        { status: 400 },
      );
    }

    await Payroll.findOneAndDelete({ _id: id, tenantId });

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
