import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { logisticsSidebarConfig } from "@/config/sidebar/logistics";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/**
 * LOG-04 (Cross-module 13): Carveout navigation toggle.
 * When `settings.modules.logistics.enabled` is false (default), Manufacturing retains its existing
 * sidebar & routes unchanged. When true, Logistics screens surface under Logistics navigation.
 */

export const LOGISTICS_CARVEOUT_ROUTES: ReadonlyArray<{ legacyManufacturingPath: string; logisticsPath: string }> = [
  { legacyManufacturingPath: "/manufacturing/shipments", logisticsPath: "/logistics" },
  { legacyManufacturingPath: "/manufacturing/customs-clearance", logisticsPath: "/logistics" },
  { legacyManufacturingPath: "/manufacturing/freight-providers", logisticsPath: "/logistics" },
  { legacyManufacturingPath: "/manufacturing/tracking", logisticsPath: "/logistics" },
  { legacyManufacturingPath: "/manufacturing/hs-codes", logisticsPath: "/logistics" },
];

export function getManufacturingSidebarForTenant(logisticsEnabled: boolean): SidebarSection[] {
  if (!logisticsEnabled) return manufacturingSidebarConfig;
  return manufacturingSidebarConfig.filter(
    (s) => s.title !== "Logistics & Shipping" && s.title !== "Customs & Compliance",
  );
}

export function getLogisticsNavConfig(logisticsEnabled: boolean): {
  enabled: boolean;
  sections: SidebarSection[];
} {
  return {
    enabled: logisticsEnabled,
    sections: logisticsEnabled ? logisticsSidebarConfig : [],
  };
}

export function resolveLogisticsRoute(pathname: string, logisticsEnabled: boolean): string | null {
  if (!logisticsEnabled) return null;
  const match = LOGISTICS_CARVEOUT_ROUTES.find(
    (r) => pathname === r.legacyManufacturingPath || pathname.startsWith(`${r.legacyManufacturingPath}/`),
  );
  return match ? match.logisticsPath : null;
}

