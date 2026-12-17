import {
  LayoutDashboard,
  Users,
  Settings,
  FileText,
  BarChart3,
  Package,
  ShoppingCart,
  Briefcase,
  Factory,
  DollarSign,
  UserCog,
  User as UserIcon,
  Activity,
  Sparkles,
  CheckSquare,
  Truck,
  CreditCard,
  CalendarDays,
  Building2,
  Network,
  Store,
  DatabaseZap,
  Plug,
  ScanText,
  Workflow,
  Zap,
  ShieldCheck,
} from "lucide-react";
import { SidebarSection } from "@/components/dashboard/DashboardSidebar";

export const adminSidebarConfig: SidebarSection[] = [
  {
    title: "Overview",
    items: [
      {
        title: "Dashboard",
        href: "/admin/dashboard",
        icon: LayoutDashboard,
      },
    ],
  },
  // {
  //   title: "Operations",
  //   items: [
  //     {
  //       title: "Tasks & Projects",
  //       href: "/admin/tasks",
  //       icon: CheckSquare,
  //     },
  //     {
  //       title: "Vendor Evaluation",
  //       href: "/admin/vendors",
  //       icon: Truck,
  //     },
  //   ],
  // },
  {
    title: "User Management",
    items: [
      {
        title: "All Users",
        href: "/admin/users",
        icon: Users,
      },
      {
        title: "My Profile",
        href: "/admin/profile",
        icon: UserIcon,
      },
      {
        title: "Activity Logs",
        href: "/admin/activity-logs",
        icon: Activity,
      },
      // {
      //   title: 'Roles & Permissions',
      //   href: '/admin/roles',
      //   icon: UserCog,
      //   disabled: true,
      // },
    ],
  },
  // {
  //   title: "Departments",
  //   items: [
  //     {
  //       title: "Finance",
  //       href: "/finance/summary",
  //       icon: DollarSign,
  //     },
  //     {
  //       title: "Sales",
  //       href: "/sales/summary",
  //       icon: ShoppingCart,
  //     },
  //     {
  //       title: "Inventory",
  //       href: "/inventory/dashboard",
  //       icon: Package,
  //     },
  //     {
  //       title: "Manufacturing",
  //       href: "/manufacturing/dashboard",
  //       icon: Factory,
  //     },
  //   ],
  // },
  {
    title: "Enterprise",
    items: [
      {
        title: "Data Migration",
        href: "/migration",
        icon: DatabaseZap,
      },
      {
        // MIG-12: migration v2 (dry run, commit, rollback); the v1 page above stays until MIG-13.
        title: "Data Migration v2",
        href: "/migration/v2",
        icon: DatabaseZap,
      },
      {
        title: "Aupulens Connect",
        href: "/integrations",
        icon: Plug,
      },
      {
        title: "Document Intelligence",
        href: "/document-intelligence",
        icon: ScanText,
      },
      {
        title: "Aupulens Studio",
        href: "/studio",
        icon: Workflow,
      },
      {
        title: "Calendar",
        href: "/calendar?module=admin",
        icon: CalendarDays,
      },
      {
        title: "Org Structure",
        href: "/admin/org-structure",
        icon: Building2,
      },
      {
        title: "Business Twin",
        href: "/admin/business-twin",
        icon: Network,
      },
      {
        title: "Marketplace",
        href: "/marketplace",
        icon: Store,
      },
    ],
  },
  {
    title: "System",
    items: [
      {
        title: "Reports",
        href: "/admin/reports",
        icon: FileText,
      },
      {
        title: "AI Studio",
        href: "/admin/ai-studio",
        icon: Sparkles,
      },
      {
        title: "Automations",
        href: "/crm/automations",
        icon: Zap,
      },
      {
        title: "AI Insights",
        href: "/crm/ai",
        icon: Sparkles,
      },
      {
        title: "AI Control Center",
        href: "/crm/ai/dashboard",
        icon: LayoutDashboard,
      },
      {
        title: "Security & Trust",
        href: "/admin/security",
        icon: ShieldCheck,
      },
      {
        title: "Settings",
        href: "/admin/settings",
        icon: Settings,
      },
      {
        title: "Billing",
        href: "/admin/billing",
        icon: CreditCard,
      },
    ],
  },
];
