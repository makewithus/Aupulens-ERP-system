import { Truck, Ship, Globe, MapPin, FileText, LayoutDashboard } from "lucide-react";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

export const logisticsSidebarConfig: SidebarSection[] = [
  {
    title: "Logistics",
    items: [
      { title: "Overview", href: "/logistics", icon: LayoutDashboard },
      { title: "Shipments", href: "/manufacturing/shipments", icon: Truck },
      { title: "Freight Carriers", href: "/manufacturing/freight-providers", icon: Ship },
      { title: "Live Tracking", href: "/manufacturing/tracking", icon: MapPin },
      { title: "Customs Entries", href: "/manufacturing/customs-clearance", icon: FileText },
      { title: "HS Tariff Master", href: "/manufacturing/hs-codes", icon: Globe },
    ],
  },
];

