"use client";
import { confirmDialog } from "@/components/providers/ConfirmRoot";

import { StatCard } from "@/components/admin/StatCard";
import { UsersTable } from "@/components/admin/UsersTable";
import { Suspense, useEffect, useState } from "react";
import { useAiPrefill } from "@/lib/hooks/useAiPrefill";
import { useSession, signOut } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { Button } from "@/components/ui/button";
import {
  Users as UsersIcon,
  UserPlus,
  UserCheck,
  UserX,
} from "lucide-react";
import { getUserRoleOption } from "@/lib/admin/roleModules";
import { AddUserDialog } from "@/components/admin/AddUserDialog";
import { EditUserDialog } from "@/components/admin/EditUserDialog";
import { useSyncStateFromSearchParams } from "@/lib/hooks/useSyncStateFromSearchParams";

interface User {
  _id: string;
  name: string;
  email: string;
  phone: string;
  role: string;
  userRole?: string;
  department?: string;
  employeeId?: string;
  designation?: string;
  status: string;
  createdAt: string;
  permissions?: string[];
}

export default function UsersPage() {
  return (
    <Suspense fallback={null}>
      <UsersPageInner />
    </Suspense>
  );
}

function UsersPageInner() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [users, setUsers] = useState<User[]>([]);
  const [filteredUsers, setFilteredUsers] = useState<User[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isAddUserOpen, setIsAddUserOpen] = useState(false);
  const [aiUserData, setAiUserData] = useState<any>(undefined);

  // AI-native: extract the new user's details → open Add User pre-filled.
  useAiPrefill("admin_user", (p) => {
    const d = p.data || {};
    setAiUserData({
      name: d.name || "",
      email: d.email || "",
      phone: d.phone || "",
      password: d.password || "",
      role: getUserRoleOption(d.role)?.value || "",
      department: d.department || "",
      designation: d.designation || "",
    });
    setIsAddUserOpen(true);
  });
  const [isEditUserOpen, setIsEditUserOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  // AI-native "redirect with filters" — seed filter state from the URL
  // synchronously (lazy useState initializer) so the very first fetch
  // already uses them. `debouncedSearch` is seeded too (not just
  // `searchQuery`) so a seeded search term doesn't wait out its normal
  // 300ms typing-debounce.
  const [searchQuery, setSearchQuery] = useState(() => searchParams.get("search") || "");
  const [debouncedSearch, setDebouncedSearch] = useState(() => searchParams.get("search") || "");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>(() => searchParams.get("status") || "all");
  const [dateFrom, setDateFrom] = useState(() => searchParams.get("dateFrom") || "");
  const [dateTo, setDateTo] = useState(() => searchParams.get("dateTo") || "");

  // Re-applies the same filters above if the AI assistant redirects here
  // again with new ones while this page is already open — see the hook's
  // own doc for why the useState initializers alone aren't enough.
  useSyncStateFromSearchParams({
    searchQuery: () => setSearchQuery(searchParams.get("search") || ""),
    debouncedSearch: () => setDebouncedSearch(searchParams.get("search") || ""),
    dateFrom: () => setDateFrom(searchParams.get("dateFrom") || ""),
    dateTo: () => setDateTo(searchParams.get("dateTo") || ""),
  });
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const LIMIT = 25;
  const [stats, setStats] = useState({ total: 0, active: 0, inactive: 0 });

  const fetchUsers = async (currentPage = page, search = debouncedSearch, role = roleFilter, statusF = statusFilter) => {
    setIsLoading(true);
    try {
      const params = new URLSearchParams({ page: String(currentPage), limit: String(LIMIT) });
      if (search) params.set("search", search);
      if (role !== "all") params.set("role", role);
      if (statusF !== "all") params.set("status", statusF);
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      const res = await fetch(`/api/users?${params.toString()}`);
      const data = await res.json();
      if (res.ok) {
        setUsers(data.users);
        setFilteredUsers(data.users);
        setTotal(data.total ?? 0);
        setTotalPages(data.totalPages ?? 1);
        if (data.stats) setStats(data.stats);
      }
    } catch (error) {
      console.error("Error fetching users:", error);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (status === "unauthenticated") {
      router.push("/auth/admin");
    } else if (
      status === "authenticated" &&
      session?.user?.role !== "admin" &&
      session?.user?.role !== "master-admin"
    ) {
      router.push("/auth/admin");
    } else if (status === "authenticated") {
      fetchUsers();
    }
  }, [status, session, router, page, debouncedSearch, roleFilter, statusFilter, dateFrom, dateTo]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, roleFilter, statusFilter, dateFrom, dateTo]);

  const handleEditUser = (user: User) => {
    setSelectedUser(user);
    setIsEditUserOpen(true);
  };

  const handleToggleActive = async (userId: string, currentStatus: string) => {
    try {
      const newStatus = currentStatus === "active" ? "inactive" : "active";
      const res = await fetch(`/api/users/${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });

      if (res.ok) {
        fetchUsers();
      }
    } catch (error) {
      console.error("Error toggling user status:", error);
    }
  };

  const handleDeleteUser = async (userId: string) => {
    if (!await confirmDialog({ title: "Are you sure you want to delete this user?" })) return;

    try {
      const res = await fetch(`/api/users/${userId}`, {
        method: "DELETE",
      });

      if (res.ok) {
        fetchUsers();
      }
    } catch (error) {
      console.error("Error deleting user:", error);
    }
  };

  const getRoleBadgeColor = (role: string) => {
    const colors: Record<string, string> = {
      admin: "text-[#A77DFF]",
      finance: "text-[#6CADF5]",
      sales: "text-[#8AE06C]",
      inventory: "text-[#F1DF38]",
      hr: "text-[#6CADF5]",
      project: "text-[#A77DFF]",
      manufacturing: "text-[#F56868]"
    };
    return colors[role] || "bg-muted text-muted-foreground border-border";
  };

  const hasFilters =
    !!searchQuery ||
    roleFilter !== "all" ||
    statusFilter !== "all" ||
    !!dateFrom ||
    !!dateTo;

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Admin"
      pageName="User Management"
      breadcrumbs={[
        { label: "Dashboard", href: "/admin/dashboard" },
        { label: "Users" },
      ]}
      profilePath="/admin/profile"
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
      onRefresh={fetchUsers}
    >
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 min-w-0 max-w-full">
        {/* Header Section */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 sm:gap-6">
          <div className="space-y-1">
            <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">
              User Directory
            </h1>
          </div>
          <Button
            onClick={() => setIsAddUserOpen(true)}
            className="none-xl h-12 px-6 text-primary bg-tertiary border-secondary border-1 transition-all hover:bg-muted w-full sm:w-auto shrink-0"
          >
            <UserPlus className="h-4 w-4 mr-2" />
            Add New User
          </Button>
        </div>

        <div className="space-y-4">
        {/* Stats Cards */}
        <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3 items-stretch">
          <StatCard
            title="Total Users"
            value={stats.total}
            icon={UsersIcon}
            iconTone="info"
            subtitle="Registered users"
          />

          <StatCard
            title="Active Users"
            value={stats.active}
            icon={UserCheck}
            iconTone="success"
            subtitle="Currently active"
          />

          <StatCard
            title="Inactive Users"
            value={stats.inactive}
            icon={UserX}
            iconTone={stats.inactive > 0 ? "warning" : "muted"}
            subtitle="Currently inactive"
          />
        </div>

        <UsersTable
          users={filteredUsers}
          isLoading={isLoading}

          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}

          roleFilter={roleFilter}
          setRoleFilter={setRoleFilter}

          statusFilter={statusFilter}
          setStatusFilter={setStatusFilter}

          dateFrom={dateFrom}
          setDateFrom={setDateFrom}

          dateTo={dateTo}
          setDateTo={setDateTo}

          hasFilters={hasFilters}

          onEdit={handleEditUser}
          onDelete={handleDeleteUser}
          onToggleActive={handleToggleActive}

          getRoleBadgeColor={getRoleBadgeColor}
      />

      {totalPages > 1 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-1 py-3">
          <p className="text-sm text-muted-foreground">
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
      </div>
    </div>

      <AddUserDialog
        open={isAddUserOpen}
        onOpenChange={(o) => { setIsAddUserOpen(o); if (!o) setAiUserData(undefined); }}
        onSuccess={fetchUsers}
        initialData={aiUserData}
      />

      <EditUserDialog
        open={isEditUserOpen}
        onOpenChange={setIsEditUserOpen}
        user={selectedUser}
        onSuccess={fetchUsers}
      />
    </DashboardLayout>
  );
}