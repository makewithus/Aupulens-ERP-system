import { CalendarCheck, ChartColumn, FileText, Settings, UserMinus, UserPlus, Users, Wallet } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): HR, 8 items. */
export const hrSidebarConfig: SidebarSection[] = [
  {
    items: [
      {
        title: "People",
        href: "/hr/employees",
        icon: Users,
        tabs: [
          { title: "Employees", href: "/hr/employees" },
          { title: "Departments", href: "/hr/departments" },
        ],
      },
      {
        title: "Attendance and Leave",
        href: "/hr/attendance",
        icon: CalendarCheck,
        tabs: [
          { title: "Attendance", href: "/hr/attendance" },
          { title: "Leave requests", href: "/hr/leave" },
        ],
      },
      { title: "Payroll", href: "/hr/payroll", icon: Wallet },
      { title: "Hiring and Onboarding", href: "/hr/onboarding", icon: UserPlus },
      { title: "Exit", href: "/hr/exit", icon: UserMinus },
      { title: "Performance", href: "/hr/performance", icon: ChartColumn },
      {
        title: "Reports",
        href: "/hr/reports",
        icon: FileText,
        tabs: [
          { title: "Reports", href: "/hr/reports" },
          { title: "Dashboard", href: "/hr/dashboard" },
        ],
      },
      { title: "Settings", href: "/hr/settings", icon: Settings },
    ],
  },
];
