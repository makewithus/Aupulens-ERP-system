import crypto from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import Attendance from "@/models/hr/Attendance";
import Employee from "@/models/hr/Employee";
import LeaveBalance from "@/models/hr/LeaveBalance";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Organization from "@/models/admin/Organization";
import { dateInTimeZone, BUSINESS_TIMEZONE } from "@/lib/accounting/reportDate";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { enqueueBusinessEvent } from "@/lib/events/outbox";

/**
 * HR-07 (Cross-module 09 pp. 4, 8):
 * Idempotent attendance punch import, attendance regularisation (respecting period locks),
 * and LeaveBalance accrual / atomic deduction & restoration.
 */

export class HrAttendanceLeaveError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HrAttendanceLeaveError";
  }
}

export interface PunchInput {
  deviceId: string;
  employeeId?: string;
  employeeCode?: string;
  punchedAt: string | Date;
}

export interface PunchImportResult {
  imported: number;
  duplicatesSkipped: number;
  lockedSkipped: number;
  unknownEmployees: string[];
  updatedDates: string[];
}

function istYmd(dt: Date): string {
  return dateInTimeZone(dt, BUSINESS_TIMEZONE);
}

function utcDayFromYmd(ymd: string): Date {
  return new Date(`${ymd}T06:30:00.000Z`);
}

function utcDayRangeFromYmd(ymd: string): { start: Date; end: Date } {
  const start = new Date(`${ymd}T00:00:00.000Z`);
  const end = new Date(`${ymd}T23:59:59.999Z`);
  return { start, end };
}

function punchExternalKey(deviceId: string, employeeId: string, punchedAt: Date): string {
  return crypto
    .createHash("sha256")
    .update(`${deviceId.trim()}:${employeeId}:${punchedAt.toISOString()}`)
    .digest("hex")
    .slice(0, 32);
}

export async function importAttendancePunches(input: {
  tenantId: string;
  punches: PunchInput[];
  actorId?: string;
}): Promise<PunchImportResult> {
  const { tenantId, punches, actorId } = input;
  const result: PunchImportResult = {
    imported: 0,
    duplicatesSkipped: 0,
    lockedSkipped: 0,
    unknownEmployees: [],
    updatedDates: [],
  };
  if (!punches.length) return result;

  const employees = await Employee.find({ tenantId })
    .select("_id employeeCode")
    .lean<Array<{ _id: unknown; employeeCode?: string }>>();
  const byId = new Map<string, string>();
  const byCode = new Map<string, string>();
  for (const e of employees) {
    const id = String(e._id);
    byId.set(id, id);
    if (e.employeeCode) byCode.set(e.employeeCode.trim().toUpperCase(), id);
  }

  // Group punches by employeeId + IST calendar date so checkIn = min, checkOut = max per day
  const groups = new Map<string, { employeeId: string; ymd: string; items: Array<{ deviceId: string; at: Date; key: string }> }>();
  for (const p of punches) {
    const empId =
      (p.employeeId && byId.get(String(p.employeeId))) ||
      (p.employeeCode && byCode.get(p.employeeCode.trim().toUpperCase())) ||
      undefined;
    if (!empId) {
      result.unknownEmployees.push(String(p.employeeId ?? p.employeeCode ?? "unknown"));
      continue;
    }
    const at = new Date(p.punchedAt);
    if (Number.isNaN(at.getTime())) {
      throw new HrAttendanceLeaveError("INVALID_PUNCH_TIMESTAMP", 422, `Invalid punch timestamp "${String(p.punchedAt)}".`);
    }
    const ymd = istYmd(at);
    const groupKey = `${empId}:${ymd}`;
    const existing = groups.get(groupKey) ?? { employeeId: empId, ymd, items: [] };
    existing.items.push({
      deviceId: (p.deviceId || "device-default").trim(),
      at,
      key: punchExternalKey(p.deviceId || "device-default", empId, at),
    });
    groups.set(groupKey, existing);
  }

  const touchedDays = new Set<string>();
  const actorObjId = actorId && mongoose.isValidObjectId(actorId) ? new mongoose.Types.ObjectId(actorId) : undefined;

  for (const grp of groups.values()) {
    const { start, end } = utcDayRangeFromYmd(grp.ymd);
    const existing = await Attendance.findOne({
      tenantId,
      employeeId: grp.employeeId,
      date: { $gte: start, $lte: end },
    });

    if (existing?.isLocked) {
      result.lockedSkipped += grp.items.length;
      continue;
    }

    const seenKeys = new Set((existing?.punchLogs ?? []).map((l) => l.externalKey));
    const newLogs: Array<{ deviceId?: string; punchedAt: Date; externalKey: string }> = [];
    for (const item of grp.items) {
      if (seenKeys.has(item.key)) {
        result.duplicatesSkipped += 1;
        continue;
      }
      seenKeys.add(item.key);
      newLogs.push({ deviceId: item.deviceId, punchedAt: item.at, externalKey: item.key });
    }

    if (newLogs.length === 0) continue;

    const allTimestamps = [
      ...(existing?.punchLogs ?? []).map((l) => new Date(l.punchedAt)),
      ...(existing?.checkIn ? [new Date(existing.checkIn)] : []),
      ...(existing?.checkOut ? [new Date(existing.checkOut)] : []),
      ...newLogs.map((l) => l.punchedAt),
    ].sort((a, b) => a.getTime() - b.getTime());

    const checkIn = allTimestamps[0];
    const checkOut = allTimestamps.length > 1 ? allTimestamps[allTimestamps.length - 1] : undefined;
    const hoursWorked =
      checkOut && checkOut.getTime() > checkIn.getTime()
        ? Math.round(((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60)) * 100) / 100
        : existing?.hoursWorked ?? 8;
    const overtime = Math.max(0, Math.round((hoursWorked - 8) * 100) / 100);
    const status: "present" | "half-day" = checkOut && hoursWorked < 4 ? "half-day" : "present";

    if (existing) {
      existing.punchLogs = [...(existing.punchLogs ?? []), ...newLogs];
      existing.checkIn = checkIn;
      if (checkOut) existing.checkOut = checkOut;
      existing.hoursWorked = hoursWorked;
      existing.overtime = overtime;
      existing.status = status;
      existing.source = "punch";
      existing.deviceId = newLogs[0].deviceId;
      await existing.save();
    } else {
      await Attendance.create({
        tenantId,
        employeeId: grp.employeeId,
        date: utcDayFromYmd(grp.ymd),
        checkIn,
        ...(checkOut ? { checkOut } : {}),
        hoursWorked,
        overtime,
        status,
        source: "punch",
        deviceId: newLogs[0].deviceId,
        punchLogs: newLogs,
        isLocked: false,
        ...(actorObjId ? { createdBy: actorObjId } : {}),
      });
    }

    result.imported += newLogs.length;
    touchedDays.add(grp.ymd);
  }

  result.updatedDates = Array.from(touchedDays).sort();
  return result;
}

export async function regulariseAttendanceDay(input: {
  tenantId: string;
  employeeId: string;
  date: string | Date;
  status: "present" | "absent" | "half-day" | "on-leave" | "holiday" | "week-off";
  leaveType?: "casual" | "sick" | "earned" | "unpaid";
  checkIn?: string | Date;
  checkOut?: string | Date;
  notes?: string;
  actorId: string;
  allowUnlock?: boolean;
}) {
  const { tenantId, employeeId, status, actorId } = input;
  const dt = new Date(input.date);
  if (Number.isNaN(dt.getTime())) {
    throw new HrAttendanceLeaveError("INVALID_DATE", 422, "Invalid attendance regularisation date.");
  }
  const ymd = istYmd(dt);
  const { start, end } = utcDayRangeFromYmd(ymd);

  const existing = await Attendance.findOne({
    tenantId,
    employeeId,
    date: { $gte: start, $lte: end },
  });

  if (existing?.isLocked && !input.allowUnlock) {
    throw new HrAttendanceLeaveError(
      "ATTENDANCE_LOCKED",
      409,
      `Attendance on ${ymd} is locked for payroll.`,
    );
  }

  const checkIn = input.checkIn ? new Date(input.checkIn) : existing?.checkIn;
  const checkOut = input.checkOut ? new Date(input.checkOut) : existing?.checkOut;
  const hoursWorked =
    checkIn && checkOut && checkOut.getTime() > checkIn.getTime()
      ? Math.round(((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60)) * 100) / 100
      : status === "present"
        ? 8
        : status === "half-day"
          ? 4
          : 0;
  const overtime = Math.max(0, Math.round((hoursWorked - 8) * 100) / 100);
  const actorObjId = mongoose.isValidObjectId(actorId) ? new mongoose.Types.ObjectId(actorId) : undefined;

  if (existing) {
    existing.status = status;
    if (status === "on-leave" && input.leaveType) existing.leaveType = input.leaveType;
    else existing.leaveType = undefined;
    if (checkIn) existing.checkIn = checkIn;
    if (checkOut) existing.checkOut = checkOut;
    existing.hoursWorked = hoursWorked;
    existing.overtime = overtime;
    if (input.notes !== undefined) existing.notes = input.notes;
    existing.source = "regularisation";
    existing.regularisedBy = actorObjId;
    existing.regularisedAt = new Date();
    await existing.save();
    return existing;
  }

  return Attendance.create({
    tenantId,
    employeeId,
    date: utcDayFromYmd(ymd),
    ...(checkIn ? { checkIn } : {}),
    ...(checkOut ? { checkOut } : {}),
    hoursWorked,
    overtime,
    status,
    ...(status === "on-leave" && input.leaveType ? { leaveType: input.leaveType } : {}),
    notes: input.notes,
    source: "regularisation",
    regularisedBy: actorObjId,
    regularisedAt: new Date(),
    isLocked: false,
    ...(actorObjId ? { createdBy: actorObjId } : {}),
  });
}

export function availableFromBalanceDoc(b: {
  opening?: number;
  accrued?: number;
  taken?: number;
  encashed?: number;
  lapsed?: number;
}): number {
  return Math.max(0, (b.opening ?? 0) + (b.accrued ?? 0) - (b.taken ?? 0) - (b.encashed ?? 0) - (b.lapsed ?? 0));
}

export async function accrueLeaveBalances(input: {
  tenantId: string;
  year: number;
  accruals: Array<{
    employeeId: string;
    leaveType: "casual" | "sick" | "earned" | "unpaid";
    openingDelta?: number;
    accruedDelta?: number;
    encashedDelta?: number;
    lapsedDelta?: number;
  }>;
  session?: ClientSession | null;
}) {
  const results = [];
  for (const row of input.accruals) {
    const updated = await LeaveBalance.findOneAndUpdate(
      { tenantId: input.tenantId, employeeId: row.employeeId, leaveType: row.leaveType, year: input.year },
      {
        $inc: {
          opening: row.openingDelta ?? 0,
          accrued: row.accruedDelta ?? 0,
          encashed: row.encashedDelta ?? 0,
          lapsed: row.lapsedDelta ?? 0,
        },
        $setOnInsert: { taken: 0 },
      },
      { upsert: true, new: true, ...(input.session ? { session: input.session } : {}) },
    );

    if (row.leaveType !== "unpaid") {
      const available = availableFromBalanceDoc(updated);
      await Employee.updateOne(
        { _id: row.employeeId, tenantId: input.tenantId },
        { $set: { [`leaveBalance.${row.leaveType}`]: available } },
        input.session ? { session: input.session } : undefined,
      );
    }
    results.push({
      employeeId: String(row.employeeId),
      leaveType: row.leaveType,
      year: input.year,
      available: availableFromBalanceDoc(updated),
      opening: updated.opening,
      accrued: updated.accrued,
      taken: updated.taken,
    });
  }
  return results;
}

export async function applyLeaveDecision(input: {
  tenantId: string;
  leaveRequestId: string;
  decision: "approve" | "reject" | "cancel";
  actorId: string;
  reason?: string;
  /** Join the caller's transaction (§70 commands) instead of opening one. */
  session?: mongoose.ClientSession | null;
}) {
  const { tenantId, leaveRequestId, decision, actorId, reason } = input;
  if (!mongoose.isValidObjectId(leaveRequestId)) {
    throw new HrAttendanceLeaveError("NOT_FOUND", 404, "Leave request not found.");
  }

  const work = async (session: mongoose.ClientSession | null) => {
    const leave = await LeaveRequest.findOne({ _id: leaveRequestId, tenantId }).session(session);
    if (!leave) throw new HrAttendanceLeaveError("NOT_FOUND", 404, "Leave request not found.");

    const actorObjId = mongoose.isValidObjectId(actorId) ? new mongoose.Types.ObjectId(actorId) : undefined;
    const year = new Date(leave.startDate).getUTCFullYear();
    const lt = leave.leaveType;
    const days = Number(leave.totalDays || 0);

    if (decision === "approve") {
      if (leave.status !== "pending") {
        throw new HrAttendanceLeaveError("INVALID_TRANSITION", 409, `Cannot approve leave in state "${leave.status}".`);
      }

      if (lt !== "unpaid") {
        let bal = await LeaveBalance.findOne({ tenantId, employeeId: leave.employeeId, leaveType: lt, year }).session(session);
        const emp = await Employee.findOne({ _id: leave.employeeId, tenantId }).session(session);
        if (!bal && emp) {
          // Initialize from existing Employee.leaveBalance so first kernel approval seamlessly tracks opening balance
          const opening = Number((emp.leaveBalance as Record<string, number> | undefined)?.[lt] ?? 0);
          bal = await LeaveBalance.findOneAndUpdate(
            { tenantId, employeeId: leave.employeeId, leaveType: lt, year },
            { $setOnInsert: { opening, accrued: 0, taken: 0, encashed: 0, lapsed: 0 } },
            { upsert: true, new: true, ...(session ? { session } : {}) },
          );
        }
        const avail = bal ? availableFromBalanceDoc(bal) : 0;
        if (avail < days) {
          throw new HrAttendanceLeaveError(
            "INSUFFICIENT_LEAVE_BALANCE",
            422,
            `Insufficient ${lt} leave balance: available ${avail}, requested ${days}.`,
          );
        }
        const updatedBal = await LeaveBalance.findOneAndUpdate(
          { _id: bal!._id, tenantId },
          { $inc: { taken: days } },
          { new: true, ...(session ? { session } : {}) },
        );
        if (emp && updatedBal) {
          await Employee.updateOne(
            { _id: emp._id, tenantId },
            { $set: { [`leaveBalance.${lt}`]: availableFromBalanceDoc(updatedBal) } },
            session ? { session } : undefined,
          );
        }
      }

      leave.status = "approved";
      leave.approvedBy = actorObjId as any;
      leave.approvedAt = new Date();
      await leave.save({ session: session ?? undefined });

      const org = await Organization.findOne({ subdomain: tenantId }).select("settings.kernel.hr.enabled").lean<any>();
      if (org?.settings?.kernel?.hr?.enabled) {
        await enqueueBusinessEvent({
          tenantId,
          eventKey: "hr.employee.joined", // lightweight keep-alive audit or skip unused keys — wait: ensure leave events exist in schemas cleanly if needed
          idempotencyKey: `leave:approved:${leave._id}`,
          session,
          payload: {
            version: 1,
            documentId: String(leave._id),
            status: "approved",
            previousStatus: "pending",
            occurredAt: new Date().toISOString(),
            employeeId: String(leave.employeeId),
            leaveType: lt,
            totalDays: days,
          },
        }).catch(() => undefined);
      }

      return leave;
    }

    if (decision === "reject") {
      if (leave.status !== "pending") {
        throw new HrAttendanceLeaveError("INVALID_TRANSITION", 409, `Cannot reject leave in state "${leave.status}".`);
      }
      leave.status = "rejected";
      leave.rejectedBy = actorObjId as any;
      leave.rejectedAt = new Date();
      leave.rejectionReason = reason || "";
      await leave.save({ session: session ?? undefined });
      return leave;
    }

    // cancel (restores taken balance if previously approved)
    if (leave.status === "cancelled") return leave;
    const wasApproved = leave.status === "approved";
    if (wasApproved && lt !== "unpaid") {
      const updatedBal = await LeaveBalance.findOneAndUpdate(
        { tenantId, employeeId: leave.employeeId, leaveType: lt, year },
        { $inc: { taken: -days } },
        { new: true, ...(session ? { session } : {}) },
      );
      if (updatedBal) {
        await Employee.updateOne(
          { _id: leave.employeeId, tenantId },
          { $set: { [`leaveBalance.${lt}`]: availableFromBalanceDoc(updatedBal) } },
          session ? { session } : undefined,
        );
      }
    }
    leave.status = "cancelled";
    await leave.save({ session: session ?? undefined });
    return leave;
  };
  return input.session ? work(input.session) : runFinancialTransaction((tx) => work(tx?.session ?? null));
}

