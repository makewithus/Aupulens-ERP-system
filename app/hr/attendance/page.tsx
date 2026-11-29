"use client";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { confirmDialog } from "@/components/providers/ConfirmRoot";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";


import { useEffect, useState, useCallback } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { usePageRefresh } from "@/lib/hooks/usePageRefresh";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { DateRangeFilter } from "@/components/shared/DateRangeFilter";
import { ModularModal } from "@/components/dashboard/ModularModal";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TableSkeleton } from "@/components/ui/loading-skeletons";
import {
  Search,
  Plus,
  Trash2,
  Eye,
  Edit,
  Clock,
  Lock,
  CheckCircle,
  XCircle,
  AlertCircle,
  Building2,
} from "lucide-react";

interface AttendanceRecord {
  _id: string;
  employeeId: {
    _id: string;
    firstName: string;
    lastName: string;
    employeeCode: string;
    departmentId?: { _id: string; name: string; code: string };
    designation?: string;
  };
  date: string;
  checkIn?: string;
  checkOut?: string;
  hoursWorked: number;
  overtime: number;
  status: string;
  leaveType?: string;
  isLocked: boolean;
}

const statusColors: Record<string, string> = {
  present: "bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300",
  absent: "bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300",
  "half-day": "bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300",
  "on-leave": "bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300",
  holiday: "bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300",
  "week-off": "bg-accent text-muted-foreground dark:bg-accent dark:text-muted-foreground",
};

const LIMIT = 25;

export default function AttendancePage() {
  const { status } = useSession();
  const router = useRouter();
  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [employees, setEmployees] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filterDate, setFilterDate] = useState(new Date().toISOString().split("T")[0]);
  const [filterMonth, setFilterMonth] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [modalMode, setModalMode] = useState<"create" | "edit" | "view">("create");
  const [formData, setFormData] = useState<any>({});
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [stats, setStats] = useState({ present: 0, absent: 0, onLeave: 0, locked: 0 });

  const filtered = records;

  const load = useCallback(async (currentPage = page, search = debouncedSearch) => {
    try {
      setLoading(true);
      const params = new URLSearchParams({ page: String(currentPage), limit: String(LIMIT) });
      if (dateFrom || dateTo) {
        if (dateFrom) params.set("dateFrom", dateFrom);
        if (dateTo) params.set("dateTo", dateTo);
      } else if (filterDate && !filterMonth) {
        params.set("date", filterDate);
      } else if (filterMonth) {
        params.set("month", filterMonth);
      }
      if (search) params.set("search", search);
      const [attRes, empRes] = await Promise.all([
        cachedFetch(`/api/hr/attendance?${params.toString()}`),
        cachedFetch("/api/hr/employees"),
      ]);
      const attJson = await attRes.json();
      const empJson = await empRes.json();
      setRecords(attJson.items || []);
      setTotal(attJson.total ?? 0);
      setTotalPages(attJson.totalPages ?? 1);
      if (attJson.stats) setStats(attJson.stats);
      setEmployees(empJson.items || []);
    } catch {
      toast.error("Failed to load attendance");
    } finally {
      setLoading(false);
    }
  }, [filterDate, filterMonth, dateFrom, dateTo, page, debouncedSearch]);

  usePageRefresh(load);

  useEffect(() => {
    if (status === "authenticated") load();
  }, [status, router, load]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, filterDate, filterMonth, dateFrom, dateTo]);

  const handleOpenCreate = () => {
    setModalMode("create");
    setFormData({
      employeeId: "",
      date: filterDate,
      checkIn: "09:00",
      checkOut: "18:00",
      status: "present",
      leaveType: "",
    });
    setIsModalOpen(true);
  };

  const handleOpenEdit = (rec: AttendanceRecord) => {
    if (rec.isLocked) {
      toast.error("This attendance record is locked and cannot be edited");
      return;
    }
    setModalMode("edit");
    setFormData({
      ...rec,
      _id: rec._id,
      employeeId: rec.employeeId?._id || "",
      date: rec.date ? new Date(rec.date).toISOString().split("T")[0] : "",
      checkIn: rec.checkIn ? new Date(rec.checkIn).toTimeString().slice(0, 5) : "",
      checkOut: rec.checkOut ? new Date(rec.checkOut).toTimeString().slice(0, 5) : "",
    });
    setIsModalOpen(true);
  };

  const handleOpenView = (rec: AttendanceRecord) => {
    setModalMode("view");
    setFormData(rec);
    setIsModalOpen(true);
  };

  // AI-native: extract the attendance details → open the create modal pre-
  // filled. The employee is resolved to a real id server-side; the user
  // reviews and submits.
  useAiPrefill("attendance", (p) => {
    const d = p.data || {};
    const ATT_STATUSES = ["present", "absent", "half-day", "on-leave", "holiday", "week-off"];
    setModalMode("create");
    setFormData({
      employeeId: d.employeeId || "",
      date: d.date || filterDate,
      checkIn: d.checkIn || "09:00",
      checkOut: d.checkOut || "18:00",
      status: ATT_STATUSES.includes(d.status) ? d.status : "present",
      leaveType: ["casual", "sick", "earned", "unpaid"].includes(d.leaveType) ? d.leaveType : "",
    });
    setIsModalOpen(true);
  });

  const handleDelete = async (id: string) => {
    if (!await confirmDialog({ title: "Delete this attendance record?" })) return;
    try {
      const res = await cachedFetch(`/api/hr/attendance/${id}`, { method: "DELETE" });
      if (res.ok) {
        toast.success("Record deleted");
        load();
      } else {
        const err = await res.json();
        toast.error(err.error || "Delete failed");
      }
    } catch {
      toast.error("Delete error");
    }
  };

  const handleLockAttendance = async () => {
    if (!await confirmDialog({ title: `Lock all attendance for ${filterDate}? Locked records cannot be edited.` })) return;
    try {
      const res = await cachedFetch("/api/hr/attendance/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startDate: filterDate, endDate: filterDate }),
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(`Locked ${data.modifiedCount || 0} records`);
        load();
      } else {
        const err = await res.json();
        toast.error(err.error || "Lock failed");
      }
    } catch {
      toast.error("Lock error");
    }
  };

  const handleSubmit = async () => {
    if (!formData.employeeId || !formData.date) {
      toast.error("Employee and date are required");
      return;
    }
    setIsSubmitting(true);
    try {
      // Build checkIn/checkOut datetime
      const payload: any = { ...formData };
      if (formData.checkIn && formData.date) {
        payload.checkIn = new Date(`${formData.date}T${formData.checkIn}:00`).toISOString();
      }
      if (formData.checkOut && formData.date) {
        payload.checkOut = new Date(`${formData.date}T${formData.checkOut}:00`).toISOString();
      }

      const res = await cachedFetch("/api/hr/attendance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        toast.success(modalMode === "edit" ? "Record updated" : "Record created");
        setIsModalOpen(false);
        load();
      } else {
        const err = await res.json();
        toast.error(err.error || "Operation failed");
      }
    } catch {
      toast.error("Submission error");
    } finally {
      setIsSubmitting(false);
    }
  };

  // Summary stats — from the server, scoped to the applied date/month filter
  // but unaffected by pagination (see stats in the API response).
  const { present, absent, onLeave, locked } = stats;

  return (
    <>
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 sm:space-y-8 min-w-0 max-w-full">
        <div>
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">Attendance</h1>
          <p className="text-sm text-muted-foreground mt-1">Track and manage daily employee attendance</p>
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Card className="border-border/40">
            <CardContent className="p-4 flex items-center gap-3">
              <CheckCircle className="h-8 w-8 text-green-500 shrink-0" />
              <div>
                <p className="text-2xl font-black">{present}</p>
                <p className="text-xs text-muted-foreground">Present</p>
              </div>
            </CardContent>
          </Card>
          <Card className="border-border/40">
            <CardContent className="p-4 flex items-center gap-3">
              <XCircle className="h-8 w-8 text-red-500 shrink-0" />
              <div>
                <p className="text-2xl font-black">{absent}</p>
                <p className="text-xs text-muted-foreground">Absent</p>
              </div>
            </CardContent>
          </Card>
          <Card className="border-border/40">
            <CardContent className="p-4 flex items-center gap-3">
              <AlertCircle className="h-8 w-8 text-blue-500 shrink-0" />
              <div>
                <p className="text-2xl font-black">{onLeave}</p>
                <p className="text-xs text-muted-foreground">On Leave</p>
              </div>
            </CardContent>
          </Card>
          <Card className="border-border/40">
            <CardContent className="p-4 flex items-center gap-3">
              <Lock className="h-8 w-8 text-amber-500 shrink-0" />
              <div>
                <p className="text-2xl font-black">{locked}</p>
                <p className="text-xs text-muted-foreground">Locked</p>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Filters & Actions */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex gap-3 flex-1 flex-wrap">
            <div className="relative w-full sm:w-auto flex-1 sm:max-w-xs min-w-[200px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input placeholder="Search employee..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="pl-9" />
            </div>
            <Input
              type="date"
              value={filterDate}
              onChange={(e) => {
                setFilterDate(e.target.value);
                setFilterMonth("");
                setDateFrom("");
                setDateTo("");
              }}
              className="w-full sm:w-44"
            />
            <Input
              type="month"
              value={filterMonth}
              onChange={(e) => {
                setFilterMonth(e.target.value);
                setFilterDate("");
                setDateFrom("");
                setDateTo("");
              }}
              className="w-full sm:w-44"
              placeholder="Month view"
            />
            <DateRangeFilter
              dateFrom={dateFrom}
              dateTo={dateTo}
              onDateFromChange={(v) => {
                setDateFrom(v);
                if (v) { setFilterDate(""); setFilterMonth(""); }
              }}
              onDateToChange={(v) => {
                setDateTo(v);
                if (v) { setFilterDate(""); setFilterMonth(""); }
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2 w-full md:w-auto">
            <Button variant="outline" onClick={handleLockAttendance} className="w-full sm:w-auto gap-2">
              <Lock className="h-4 w-4" />
              Lock Day
            </Button>
            <Button onClick={handleOpenCreate} className="w-full sm:w-auto gap-2">
              <Plus className="h-4 w-4" />
              Mark Attendance
            </Button>
          </div>
        </div>

        {/* Attendance Table */}
        {loading ? (
          <TableSkeleton rows={8} columns={8} />
        ) : filtered.length === 0 ? (
          <Card className="border-border/40">
            <CardContent className="p-12 text-center">
              <Clock className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="font-bold text-lg">No attendance records</h3>
              <p className="text-sm text-muted-foreground">Mark attendance to get started</p>
            </CardContent>
          </Card>
        ) : (
          <Card className="border-border/40">
            <CardContent className="p-0">
              <div className="overflow-x-auto w-full min-w-0">
                <Table className="min-w-[850px]">
                <TableHeader>
                  <TableRow className="bg-muted/30 hover:bg-muted/30">
                    <TableHead>Employee</TableHead>
                    <TableHead>Department</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Check In</TableHead>
                    <TableHead>Check Out</TableHead>
                    <TableHead>Hours</TableHead>
                    <TableHead>OT</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((rec) => (
                    <TableRow key={rec._id} className="hover:bg-muted/20">
                      <TableCell>
                        <div className="font-medium">{rec.employeeId?.firstName} {rec.employeeId?.lastName}</div>
                        <div className="text-xs text-muted-foreground font-mono">{rec.employeeId?.employeeCode}</div>
                      </TableCell>
                      <TableCell>
                        {rec.employeeId?.departmentId ? (
                          <div>
                            <div className="text-xs font-medium">{rec.employeeId.departmentId.name}</div>
                            <div className="text-xs text-muted-foreground font-mono">{rec.employeeId.departmentId.code}</div>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>{new Date(rec.date).toLocaleDateString()}</TableCell>
                      <TableCell>{rec.checkIn ? new Date(rec.checkIn).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "-"}</TableCell>
                      <TableCell>{rec.checkOut ? new Date(rec.checkOut).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "-"}</TableCell>
                      <TableCell className="font-sans tabular-nums">{rec.hoursWorked?.toFixed(1) || "0"}</TableCell>
                      <TableCell className="font-sans tabular-nums">{rec.overtime?.toFixed(1) || "0"}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <Badge className={statusColors[rec.status] || ""}>{rec.status}</Badge>
                          {rec.isLocked && <Lock className="h-3 w-3 text-amber-500" />}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button size="icon" variant="ghost" onClick={() => handleOpenView(rec)} className="h-7 w-7">
                            <Eye className="h-3.5 w-3.5" />
                          </Button>
                          {!rec.isLocked && (
                            <>
                              <Button size="icon" variant="ghost" onClick={() => handleOpenEdit(rec)} className="h-7 w-7">
                                <Edit className="h-3.5 w-3.5" />
                              </Button>
                              <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive" onClick={() => handleDelete(rec._id)}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
              {totalPages > 1 && (
                <div className="flex flex-col sm:flex-row items-center justify-between gap-4 px-4 py-3 border-t">
                  <p className="text-sm text-muted-foreground text-center sm:text-left">
                    Showing {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, total)} of {total}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
                      Previous
                    </Button>
                    <span className="text-sm">Page {page} of {totalPages}</span>
                    <Button variant="outline" size="sm" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}>
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {/* Modal */}
      <ModularModal
        open={isModalOpen}
        onOpenChange={setIsModalOpen}
        title={modalMode === "create" ? "Mark Attendance" : modalMode === "edit" ? "Edit Attendance" : "Attendance Details"}
      >
        <div className="space-y-4 p-1">
          {modalMode === "view" ? (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Employee</label>
                <p className="font-bold">{formData.employeeId?.firstName} {formData.employeeId?.lastName}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Date</label>
                <p>{formData.date && new Date(formData.date).toLocaleDateString()}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Check In</label>
                <p>{formData.checkIn ? new Date(formData.checkIn).toLocaleTimeString() : "N/A"}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Check Out</label>
                <p>{formData.checkOut ? new Date(formData.checkOut).toLocaleTimeString() : "N/A"}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Hours Worked</label>
                <p>{formData.hoursWorked?.toFixed(1) || 0}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Overtime</label>
                <p>{formData.overtime?.toFixed(1) || 0}</p>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Status</label>
                <Badge className={statusColors[formData.status] || ""}>{formData.status}</Badge>
              </div>
              <div>
                <label className="text-xs font-semibold text-muted-foreground uppercase">Locked</label>
                <p>{formData.isLocked ? "Yes" : "No"}</p>
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-semibold text-muted-foreground">Employee *</label>
                  <Select value={formData.employeeId || ""} onValueChange={(v) => setFormData({ ...formData, employeeId: v })}>
                    <SelectTrigger>
                      <SelectValue placeholder="Select Employee" />
                    </SelectTrigger>
                    <SelectContent>
                      {employees.map((emp: any) => (
                        <SelectItem key={emp._id} value={emp._id}>
                          {emp.firstName} {emp.lastName} ({emp.employeeCode})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="text-xs font-semibold text-muted-foreground">Date *</label>
                  <Input type="date" value={formData.date || ""} onChange={(e) => setFormData({ ...formData, date: e.target.value })} />
                </div>
                <div>
                  <label className="text-xs font-semibold text-muted-foreground">Status</label>
                  <Select value={formData.status || "present"} onValueChange={(v) => setFormData({ ...formData, status: v })}>
                    <SelectTrigger>
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="present">Present</SelectItem>
                      <SelectItem value="absent">Absent</SelectItem>
                      <SelectItem value="half-day">Half Day</SelectItem>
                      <SelectItem value="on-leave">On Leave</SelectItem>
                      <SelectItem value="holiday">Holiday</SelectItem>
                      <SelectItem value="week-off">Week Off</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {formData.status === "on-leave" && (
                  <div>
                    <label className="text-xs font-semibold text-muted-foreground">Leave Type</label>
                    <Select value={formData.leaveType || ""} onValueChange={(v) => setFormData({ ...formData, leaveType: v })}>
                      <SelectTrigger>
                        <SelectValue placeholder="Select Leave Type" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="casual">Casual</SelectItem>
                        <SelectItem value="sick">Sick</SelectItem>
                        <SelectItem value="earned">Earned</SelectItem>
                        <SelectItem value="unpaid">Unpaid</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div>
                  <label className="text-xs font-semibold text-muted-foreground">Check In</label>
                  <Input type="time" value={formData.checkIn || ""} onChange={(e) => setFormData({ ...formData, checkIn: e.target.value })} />
                </div>
                <div>
                  <label className="text-xs font-semibold text-muted-foreground">Check Out</label>
                  <Input type="time" value={formData.checkOut || ""} onChange={(e) => setFormData({ ...formData, checkOut: e.target.value })} />
                </div>
              </div>
              <div className="flex justify-end gap-3 pt-4 border-t">
                <Button variant="outline" onClick={() => setIsModalOpen(false)}>Cancel</Button>
                <Button onClick={handleSubmit} disabled={isSubmitting}>
                  {isSubmitting ? "Saving..." : modalMode === "edit" ? "Update" : "Save"}
                </Button>
              </div>
            </>
          )}
        </div>
      </ModularModal>
    </>
  );
}
