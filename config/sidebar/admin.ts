import { Bot, Building2, CreditCard, DatabaseZap, Plug, ScrollText, Settings, Users } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/** NAV-04 (PRD §61.15): Admin, 8 items. */
export const adminSidebarConfig: SidebarSection[] = [
  {
    items: [
      { title: "Users and Roles", href: "/admin/users", icon: Users },
      { title: "Entities and Org", href: "/admin/org-structure", icon: Building2 },
      {
        title: "Agents and Rules",
        href: "/admin/ai-policies",
        icon: Bot,
        tabs: [
          { title: "Agent rules", href: "/admin/ai-policies" },
          { title: "AI Studio", href: "/admin/ai-studio" },
          { title: "Workflow Studio", href: "/studio" },
          { title: "Automations", href: "/crm/automations" },
          { title: "CRM workflows", href: "/crm/workflows" },
          { title: "AI Insights", href: "/crm/ai" },
          { title: "AI Control Center", href: "/crm/ai/dashboard" },
          { title: "Marketplace", href: "/marketplace" },
        ],
      },
      {
        title: "Integrations",
        href: "/integrations",
        icon: Plug,
        tabs: [
          { title: "Connections", href: "/integrations" },
          { title: "Document Intelligence", href: "/document-intelligence" },
        ],
      },
      {
        title: "Data Migration",
        href: "/migration/v2",
        match: "/migration",
        icon: DatabaseZap,
        tabs: [
          { title: "Migrations", href: "/migration/v2" },
          { title: "Earlier imports", href: "/migration" },
        ],
      },
      { title: "Audit", href: "/admin/activity-logs", icon: ScrollText },
      { title: "Billing", href: "/admin/billing", icon: CreditCard },
      {
        title: "Settings",
        href: "/admin/settings",
        icon: Settings,
        tabs: [
          { title: "Company", href: "/admin/settings" },
          { title: "Security and trust", href: "/admin/security" },
        ],
      },
    ],
  },
];
