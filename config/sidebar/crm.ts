import { Activity, Building2, ChartColumn, Contact, FileSignature, LifeBuoy, Megaphone, Target, UserPlus } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): CRM, 9 items. */
export const crmSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Leads", href: "/crm/leads", icon: UserPlus },
      {
        title: "Opportunities",
        href: "/crm/opportunities",
        icon: Target,
        tabs: [
          { title: "List", href: "/crm/opportunities" },
          { title: "Pipeline", href: "/crm/pipeline" },
          { title: "Quotes", href: "/crm/quotes" },
        ],
      },
      {
        title: "Customers",
        href: "/crm/accounts",
        icon: Building2,
        tabs: [
          { title: "Customers", href: "/crm/accounts" },
          { title: "Onboarding", href: "/crm/onboarding" },
          { title: "Handoffs", href: "/crm/handoffs" },
        ],
      },
      { title: "Contacts", href: "/crm/contacts", icon: Contact },
      {
        title: "Activities",
        href: "/crm/activities",
        icon: Activity,
        tabs: [
          { title: "Activities", href: "/crm/activities" },
          { title: "Tasks", href: "/crm/tasks" },
          { title: "Communications", href: "/crm/communications" },
          { title: "Notifications", href: "/crm/notifications" },
        ],
      },
      {
        title: "Cases",
        href: "/crm/cases",
        icon: LifeBuoy,
        tabs: [
          { title: "Cases", href: "/crm/cases" },
          { title: "Support", href: "/crm/support" },
        ],
      },
      { title: "Campaigns", href: "/crm/campaigns", icon: Megaphone },
      { title: "Contracts", href: "/crm/contracts", icon: FileSignature },
      {
        title: "Reports",
        href: "/crm/reports",
        icon: ChartColumn,
        tabs: [
          { title: "Reports", href: "/crm/reports" },
          { title: "Dashboard", href: "/crm/dashboard" },
        ],
      },
    ],
  },
];
