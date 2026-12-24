import { financeNativeSidebarConfig } from "@/config/sidebar/financeNative";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";

/**
 * NAV-01 (PRD §61.12.5): the 14-item Finance sidebar is on for every company,
 * independent of `settings.ai.nativeNav`. All folded pages remain reachable
 * via `config/navigation/financeSearchIndex.ts` in GlobalSearch and CommandBar (⌘K).
 */
export const financeSidebarConfig: SidebarSection[] = financeNativeSidebarConfig;
