import { ChartColumn, Clock, Columns3, FolderKanban, Receipt, Users } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): Projects, 6 items. */
export const projectsSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Projects", href: "/projects", icon: FolderKanban },
      { title: "Board", href: "/projects/board", icon: Columns3 },
      { title: "Timesheets", href: "/projects/timesheets", icon: Clock },
      { title: "Billing", href: "/projects/billing", icon: Receipt },
      { title: "Resources", href: "/projects/resources", icon: Users },
      { title: "Reports", href: "/projects/dashboard", icon: ChartColumn },
    ],
  },
];
