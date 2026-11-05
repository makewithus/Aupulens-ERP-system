import { sanitizeEmployeePayload, validateEmployee } from "@/lib/hr/employeeValidation";
import { friendlyError } from "@/lib/errors/friendlyError";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Employee from "@/models/hr/Employee";
import User from "@/models/auth/User";
import "@/models/hr/Department";
import bcrypt from "bcryptjs";
import { ENTITY_STATUS } from "@/lib/constants/statuses";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";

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

    const employee = await Employee.findOne({ _id: id, tenantId })
      .populate("departmentId", "name code")
      .populate("reportingManagerId", "firstName lastName employeeCode")
      .populate("userId", "name email role status")
      .populate("chatter.authorId", "name")
      .lean();

    if (!employee) {
      return NextResponse.json(
        { error: "Employee not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ employee });
  } catch (error: any) {
    return NextResponse.json({ error: friendlyError(error, "We couldn't complete this request. Please try again.") }, { status: 500 });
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
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const body = sanitizeEmployeePayload(await req.json());
    await connectDB();

    // The link decides whose login the sync below edits, so a request can't repoint it.
    if (body.userId) {
      const current = await Employee.findOne({ _id: id, tenantId }).select("userId").lean<{ userId?: unknown }>();
      if (String(current?.userId ?? "") !== String(body.userId?._id ?? body.userId)) {
        return NextResponse.json({ error: "An employee's linked user can't be changed here." }, { status: 400 });
      }
    }

    const fieldErrors = validateEmployee(body, { partial: true });
    if (Object.keys(fieldErrors).length > 0) {
      return NextResponse.json({ error: Object.values(fieldErrors)[0], fieldErrors }, { status: 400 });
    }

    // Recalculate salary if salary fields are provided
    if (body.salary) {
      const s = body.salary;
      s.grossSalary = (s.basic || 0) + (s.hra || 0) + (s.da || 0) + (s.specialAllowance || 0);
      const d = s.deductions || {};
      const totalDeductions =
        (d.pf || 0) + (d.esi || 0) + (d.professionalTax || 0) + (d.tds || 0) + (d.otherDeductions || 0);
      s.netSalary = s.grossSalary - totalDeductions;
    }

    // ── Handle "Create User Account" from edit mode ──
    if (body.createUserAccount && !body.userId) {
      const existingUser = await User.findOne({
        email: (body.email || "").toLowerCase(),
        tenantId,
      });
      if (existingUser) {
        body.userId = existingUser._id;
        await User.findOneAndUpdate(
          { _id: existingUser._id, tenantId },
          {
            $set: {
              employeeId: body.employeeCode,
              designation: body.designation,
            },
          },
        );
      } else {
        const defaultPassword = body.userPassword || "Aupulens@123";
        const hashedPassword = await bcrypt.hash(defaultPassword, 12);
        const currentEmp = await Employee.findOne({ _id: id, tenantId }).lean();
        const newUser = await User.create({
          tenantId,
          name: `${body.firstName || currentEmp?.firstName || ""} ${body.lastName || currentEmp?.lastName || ""}`.trim(),
          email: (body.email || currentEmp?.email || "").toLowerCase(),
          phone: body.phone || currentEmp?.phone || "",
          password: hashedPassword,
          role: body.userRole || "hr",
          department: body.department || "",
          employeeId: body.employeeCode || currentEmp?.employeeCode || "",
          designation: body.designation || currentEmp?.designation || "",
          status: ENTITY_STATUS.ACTIVE,
          dateOfJoining: body.dateOfJoining ? new Date(body.dateOfJoining) : currentEmp?.dateOfJoining || new Date(),
          createdBy: session.user.id,
        });
        body.userId = newUser._id;
      }
    }
    // Remove helper flags before saving
    delete body.createUserAccount;
    delete body.userPassword;
    delete body.userRole;

    const employee = await Employee.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: body },
      { new: true },
    )
      .populate("departmentId", "name code")
      .populate("reportingManagerId", "firstName lastName employeeCode")
      .populate("userId", "name email role status");

    if (!employee) {
      return NextResponse.json(
        { error: "Employee not found" },
        { status: 404 },
      );
    }

    await safeEmitEvent(tenantId, "master_data.changed", { model: "Employee", id: String(employee._id), tenantId });

    // ── Sync fields back to linked User ──
    if (employee.userId) {
      const userUpdate: any = {};
      if (body.firstName || body.lastName) {
        userUpdate.name = `${employee.firstName} ${employee.lastName}`;
      }
      // An email change on an admin's login is an account takeover route, so only an admin may do it.
      const linkedRole = (employee.userId as any)?.role;
      const canEditLogin = !["admin", "master-admin"].includes(linkedRole) || ["admin", "master-admin"].includes(session.user.role as string);
      if (body.email && canEditLogin) userUpdate.email = employee.email;
      if (body.phone) userUpdate.phone = employee.phone;
      if (body.designation) userUpdate.designation = employee.designation;
      if (body.employeeCode) userUpdate.employeeId = employee.employeeCode;

      if (Object.keys(userUpdate).length > 0) {
        const userId = typeof employee.userId === "object" && "_id" in employee.userId
          ? (employee.userId as any)._id
          : employee.userId;
        await User.findOneAndUpdate(
          { _id: userId, tenantId },
          { $set: userUpdate },
        );
      }
    }

    return NextResponse.json({ success: true, employee });
  } catch (error: any) {
    return NextResponse.json({ error: friendlyError(error, "We couldn't complete this request. Please try again.") }, { status: 500 });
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
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await connectDB();

    const employee = await Employee.findOneAndDelete({ _id: id, tenantId });

    if (!employee) {
      return NextResponse.json(
        { error: "Employee not found" },
        { status: 404 },
      );
    }

    // ── Unlink from User ──
    if (employee.userId) {
      await User.findOneAndUpdate(
        { _id: employee.userId, tenantId },
        { $unset: { employeeId: "" } },
      );
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: friendlyError(error, "We couldn't complete this request. Please try again.") }, { status: 500 });
  }
}
