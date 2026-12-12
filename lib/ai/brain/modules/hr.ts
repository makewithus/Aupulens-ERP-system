import { businessDate } from "@/lib/accounting/reportDate";
import mongoose from "mongoose";
import Employee from "@/models/hr/Employee";
import Department from "@/models/hr/Department";
import Attendance from "@/models/hr/Attendance";
import LeaveRequest from "@/models/hr/LeaveRequest";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, isStepRef, type BrainModule } from "../tools";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { todayIST } from "@/lib/ai/taskFlow/dates";

/**
 * Approved leave overlapping today, as the HR Leave screen overlaps ranges. Leave dates are stored as UTC midnight of the
 * calendar date, so today is matched by calendar date. shortcut: today is IST like the other AI date helpers, not the tenant's time zone.
 */
export const onLeaveTodayFilter = (tenantId: string, now = new Date()) => {
  const today = todayIST(now);
  return { tenantId, status: "approved", startDate: { $lte: new Date(`${today}T23:59:59.999Z`) }, endDate: { $gte: new Date(`${today}T00:00:00.000Z`) } };
};

export const hr: BrainModule = {
  module: "hr",
  write: {
    create_leave_request: {
      action: "create_leave_request",
      exportedProperties: ["id", "employeeId", "leaveType", "status", "totalDays"],
      describeDependent(args, refLabel) {
        const emp = refLabel(args.employeeId) ?? (args.employee ? `"${args.employee}"` : "employee (not given)");
        const type = args.leaveType ? `${args.leaveType} leave` : "leave";
        const dates = args.startDate
          ? ` from ${args.startDate}${args.endDate && args.endDate !== args.startDate ? ` to ${args.endDate}` : ""}`
          : "";
        const reason = args.reason ? ` (reason: "${args.reason}")` : "";
        return `Submit a pending ${type} request for ${emp}${dates}${reason}. Balance and eligibility are checked when the step runs; leave is deducted only upon manager approval.`;
      },
      async precheck(args, scope) {
        if (!args.employee && !args.employeeId) {
          return { ask: "Which employee is this leave request for?" };
        }
        if (args.employeeId && !isStepRef(args.employeeId)) {
          if (!mongoose.isValidObjectId(args.employeeId)) return { ask: "Employee not found in your workspace." };
          const emp = await Employee.findOne({ _id: args.employeeId, tenantId: scope.tenantId }).select("name status").lean<any>();
          if (!emp) return { ask: "Employee not found in your workspace." };
          if (emp.status === "inactive" || emp.status === "terminated") return { ask: `Cannot submit leave for inactive employee "${emp.name || args.employeeId}".` };
        }
        if (!args.leaveType) {
          return { ask: "What type of leave is requested? (casual, sick, earned, or unpaid)" };
        }
        const lt = String(args.leaveType).toLowerCase().trim();
        if (!["casual", "sick", "earned", "unpaid"].includes(lt)) {
          return { ask: `Invalid leave type "${args.leaveType}". Please choose from: casual, sick, earned, or unpaid.` };
        }
        if (!args.startDate) {
          return { ask: "What is the start date (and end date) for the leave? (YYYY-MM-DD)" };
        }
        if (!args.reason || typeof args.reason !== "string" || args.reason.trim().length < 3) {
          return { ask: "Please provide a reason or note for the leave request (at least 3 characters)." };
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const l = await LeaveRequest.findOne({ _id: id, tenantId }).select("status totalDays employeeId leaveType").lean<any>();
        if (!l || l.status !== "pending") return false;
        if (args.employeeId && mongoose.isValidObjectId(args.employeeId) && String(l.employeeId) !== String(args.employeeId)) return false;
        if (args.leaveType && l.leaveType !== String(args.leaveType).toLowerCase().trim()) return false;
        return true;
      },
      spec: {
        name: "create_leave_request",
        description: "Submit a leave request for an employee (casual, sick, earned, or unpaid). Checks available leave balance and records the request in 'pending' status for manager approval. Never approves or rejects leave requests; leave balance is deducted only upon human approval on the HR Leave screen.",
        parameters: {
          type: "object",
          properties: {
            employee: text("Employee name or code"),
            employeeId: text(`Employee id, if known. ${REF_NOTE}`),
            leaveType: {
              type: "string",
              enum: ["casual", "sick", "earned", "unpaid"],
              description: "Type of leave: casual, sick, earned, or unpaid",
            },
            startDate: text("Leave start date YYYY-MM-DD"),
            endDate: text("Leave end date YYYY-MM-DD (defaults to startDate for single-day leave)"),
            reason: text("Reason or note for the leave request"),
          },
          required: ["leaveType", "startDate", "reason"],
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    hr_lookup: lookupTool(
      "hr_lookup",
      "List, count or total HR employees, departments, attendance records and leave requests.",
      {
        employee: {
          model: Employee,
          search: ["firstName", "lastName", "employeeCode", "email", "phone", "designation"],
          statusField: "lifecycleStatus",
          dateField: "dateOfJoining",
          sort: { dateOfJoining: -1 },
          fields: {
            code: "employeeCode",
            firstName: "firstName",
            lastName: "lastName",
            email: "email",
            phone: "phone",
            designation: "designation",
            employmentType: "employmentType",
            workLocation: "workLocation",
            dateOfJoining: "dateOfJoining",
            status: "lifecycleStatus",
            casualLeave: "leaveBalance.casual",
            sickLeave: "leaveBalance.sick",
            earnedLeave: "leaveBalance.earned",
          },
          links: {
            departmentId: "departmentId",
            reportingManagerId: "reportingManagerId",
          },
        },
        department: {
          model: Department,
          search: ["name", "code", "costCenter"],
          fields: {
            name: "name",
            code: "code",
            description: "description",
            costCenter: "costCenter",
            isActive: "isActive",
          },
          links: {
            headOfDepartmentId: "headOfDepartment",
            parentDepartmentId: "parentDepartmentId",
          },
        },
        attendance: {
          model: Attendance,
          search: ["notes"],
          statusField: "status",
          dateField: "date",
          amountField: "hoursWorked",
          sort: { date: -1 },
          fields: {
            date: "date",
            status: "status",
            hoursWorked: "hoursWorked",
            overtime: "overtime",
            leaveType: "leaveType",
            notes: "notes",
          },
          links: {
            employeeId: "employeeId",
          },
        },
        leave_request: {
          model: LeaveRequest,
          search: ["reason", "leaveType"],
          statusField: "status",
          dateField: "startDate",
          amountField: "totalDays",
          sort: { startDate: -1 },
          fields: {
            leaveType: "leaveType",
            startDate: "startDate",
            endDate: "endDate",
            totalDays: "totalDays",
            reason: "reason",
            status: "status",
            rejectionReason: "rejectionReason",
          },
          links: {
            employeeId: "employeeId",
          },
        },
      },
      {
        employeeId: { model: Employee, search: ["firstName", "lastName", "employeeCode", "email"] },
        departmentId: { model: Department, search: ["name", "code"] },
        reportingManagerId: { model: Employee, search: ["firstName", "lastName", "employeeCode"] },
        headOfDepartmentId: { model: Employee, search: ["firstName", "lastName", "employeeCode"] },
        parentDepartmentId: { model: Department, search: ["name", "code"] },
      }
    ),
    employee_lookup: {
      spec: {
        name: "employee_lookup",
        description: "Find employees by name, employee code, email, designation or department. Returns profile information, department name, manager, work location, status and leave balances.",
        parameters: {
          type: "object",
          properties: {
            query: text("Employee name, code, email, or designation to search for"),
            department: text("Department name or code to filter by, optional"),
          },
          additionalProperties: false,
        },
      },
      async run(args, scope) {
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.query) {
          const rxOf = (s: string) => ({ $regex: escapeRegex(s.slice(0, 100)), $options: "i" });
          const fieldsFor = (s: string) => ["firstName", "lastName", "employeeCode", "email", "designation"].map((f) => ({ [f]: rxOf(s) }));
          // Full names ("Meera Shah") span firstName/lastName: every word must match some field.
          const words = String(args.query).trim().split(/\s+/).filter(Boolean).slice(0, 5);
          filter.$or = words.length > 1 ? [...fieldsFor(String(args.query)), { $and: words.map((w) => ({ $or: fieldsFor(w) })) }] : fieldsFor(String(args.query));
        }
        if (args.department) {
          const deptRx = { $regex: escapeRegex(String(args.department).slice(0, 100)), $options: "i" };
          const depts = await Department.find({
            tenantId: scope.tenantId,
            $or: [{ name: deptRx }, { code: deptRx }],
          }).select("_id").lean<{ _id: any }[]>();
          const deptIds = depts.map((d) => d._id);
          filter.departmentId = { $in: deptIds };
        }

        const employees = await Employee.find(filter)
          .select("employeeCode firstName lastName email phone designation departmentId reportingManagerId employmentType workLocation dateOfJoining lifecycleStatus leaveBalance")
          .populate("departmentId", "name code")
          .populate("reportingManagerId", "firstName lastName employeeCode")
          .limit(10)
          .maxTimeMS(5000)
          .lean<any[]>();

        const rows = employees.map((e) => {
          const dept = e.departmentId as any;
          const mgr = e.reportingManagerId as any;
          return {
            id: String(e._id),
            code: e.employeeCode,
            name: `${e.firstName || ""} ${e.lastName || ""}`.trim() || e.employeeCode,
            email: e.email,
            phone: e.phone,
            designation: e.designation || "Not specified",
            department: dept?.name || null,
            departmentCode: dept?.code || null,
            reportingManager: mgr ? `${mgr.firstName || ""} ${mgr.lastName || ""}`.trim() : null,
            employmentType: e.employmentType || "full-time",
            workLocation: e.workLocation || null,
            dateOfJoining: businessDate(e.dateOfJoining),
            status: e.lifecycleStatus || "active",
            leaveBalance: e.leaveBalance || { casual: 0, sick: 0, earned: 0, unpaid: 0 },
          };
        });

        return readResult("employee", rows);
      },
    },
    // PLT-11 (CM03 p. 15): Aupulens' employee tool. Salary is always masked (owner rule B06: the AI never shows
    // salary, compensation or bank details); the spec's hr.payroll.read unmasking waits for an owner decision (D40).
    get_employee: {
      spec: {
        name: "get_employee",
        description: "One or more employees' profile by name, code, email or designation: department, manager, location, status, leave balances. Salary is never shown.",
        parameters: { type: "object", properties: { query: text("Employee name, code, email or designation"), department: text("Department name or code, optional") }, additionalProperties: false },
      },
      async run(args, scope) {
        const r = await hr.read!.employee_lookup.run(args, scope);
        if ("error" in r) return r;
        return { ...r, rows: r.rows.map((row) => ({ ...row, salary: "masked" })) };
      },
    },
    hr_summary: {
      spec: {
        name: "hr_summary",
        description: "Get real-time HR and workforce overview for this workspace: total employees, active count, onboarding count, department count, pending leave requests, and employees on approved leave today. These are HR employees, not login users.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      async run(_args, scope) {
        const [
          totalEmployees,
          activeEmployees,
          onboardingEmployees,
          totalDepartments,
          pendingLeaves,
          onLeaveToday,
        ] = await Promise.all([
          Employee.countDocuments({ tenantId: scope.tenantId }),
          Employee.countDocuments({ tenantId: scope.tenantId, lifecycleStatus: "active" }),
          Employee.countDocuments({ tenantId: scope.tenantId, lifecycleStatus: { $in: ["candidate", "onboarding"] } }),
          Department.countDocuments({ tenantId: scope.tenantId, isActive: true }),
          LeaveRequest.countDocuments({ tenantId: scope.tenantId, status: "pending" }),
          LeaveRequest.distinct("employeeId", onLeaveTodayFilter(scope.tenantId)),
        ]);

        const row = {
          id: "hr_summary",
          totalEmployees,
          activeEmployees,
          onboardingEmployees,
          activeDepartments: totalDepartments,
          pendingLeaveRequests: pendingLeaves,
          onLeaveToday: onLeaveToday.length,
        };

        return readResult("hr_summary", [row]);
      },
    },
  },
};
