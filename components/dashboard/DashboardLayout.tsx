"use client";

import { toast } from "sonner";
import { ReactNode, useMemo, useState, useRef, useEffect } from "react";
import { signOut } from "next-auth/react";
import { usePathname } from "next/navigation";
import { DashboardHeader, BreadcrumbItem } from "./DashboardHeader";
import { DashboardBreadcrumbs } from "./DashboardBreadcrumbs";
import { DashboardSidebar } from "./DashboardSidebar";
import { AiSidebar } from "./AiSidebar";
import { buildDashboardBreadcrumbs } from "@/lib/navigation/breadcrumbs";
import { cn } from "@/lib/utils";
import { clearAllStores } from "@/store/authStore";
import { useAiChatStore } from "@/store/aiChatStore";
import { usePageActionsStore } from "@/store/pageActionsStore";
import { filterSidebarSections } from "@/lib/modules/visibility";
import { useEnabledModules } from "@/components/dashboard/hooks/useEnabledModules";
import { DemoBanner } from "@/components/demo/DemoBanner";
import { DemoTour } from "@/components/demo/DemoTour";
import { isDemoMode } from "@/lib/demo/config";
import { Compass, FileCheck2, Landmark, Receipt, TrendingUp } from "lucide-react";

const DEMO_FINANCE_SECTION = {
  title: "Guided Demo Tour",
  items: [
    { title: "Control Tower", href: "/finance", icon: Compass },
    { title: "Sri Lakshmi Bill AI", href: "/finance/demo/bill/sri-lakshmi", icon: FileCheck2 },
    { title: "Overdue AR Queue", href: "/finance/demo/receivables", icon: Receipt },
    { title: "HDFC Bank Recon", href: "/finance/demo/activity", icon: Landmark },
    { title: "Schedule III P&L", href: "/finance/demo/pnl", icon: TrendingUp },
  ],
};

interface DashboardLayoutProps {
  children: ReactNode;
  sidebarSections?: any[];
  sidebarConfig?: any[]; 
  companyName?: string;
  dashboardTitle?: string;
  pageName?: string;
  breadcrumbs?: BreadcrumbItem[];
  userName?: string;
  userEmail?: string;
  userRole?: string;
  onSignOut?: () => void;
  onRefresh?: () => void | Promise<void>;
  className?: string;
  profilePath?: string;
  profileHref?: string; 
}

export function DashboardLayout({
  children,
  sidebarSections,
  sidebarConfig,
  companyName,
  dashboardTitle,
  pageName,
  breadcrumbs,
  userName,
  userEmail,
  userRole,
  onSignOut,
  onRefresh,
  className,
  profilePath,
  profileHref,
}: DashboardLayoutProps) {
  const configuredSections = sidebarSections || sidebarConfig || [];
  const pathname = usePathname();
  const shouldFilterModules = userRole === "admin";
  const { enabledModules, loaded: enabledModulesLoaded } = useEnabledModules(shouldFilterModules);
  // Keep the sidebar shell mounted while entitlements load, but avoid showing
  // a temporary admin-only navigation tree before the tenant module list is known.
  const modulesForSidebar = shouldFilterModules && enabledModulesLoaded
    ? (enabledModules?.length ? enabledModules : ["admin"])
    : null;
  const baseSections = useMemo(
    () =>
      filterSidebarSections(
        configuredSections,
        modulesForSidebar,
      ),
    [configuredSections, modulesForSidebar],
  );
  const visibleSections = useMemo(() => {
    if (!isDemoMode() || !pathname?.startsWith("/finance") || baseSections.length === 0) {
      return baseSections;
    }
    const alreadyHasDemo = baseSections.some((sec: any) =>
      sec.items?.some((item: any) => item.href === "/finance/demo/pnl"),
    );
    return alreadyHasDemo ? baseSections : [DEMO_FINANCE_SECTION, ...baseSections];
  }, [baseSections, pathname]);
  const sections = visibleSections;
  const profile = profilePath || profileHref;
  const resolvedBreadcrumbs = useMemo(
    () =>
      buildDashboardBreadcrumbs({
        pathname: pathname || "/",
        sidebarSections: sections,
        explicitBreadcrumbs: breadcrumbs,
        dashboardTitle,
        pageName,
        userRole,
      }),
    [pathname, sections, breadcrumbs, dashboardTitle, pageName, userRole],
  );
  // Pages that live under a shared module `layout.tsx` (this component
  // mounted once, not per-page) can't pass `onRefresh` as a prop — they
  // register it via usePageRefresh() instead. A directly-passed prop always
  // wins, so pages that still own their DashboardLayout call are unaffected.
  const registeredOnRefresh = usePageActionsStore((s) => s.onRefresh);
  const effectiveOnRefresh = onRefresh || registeredOnRefresh || undefined;

  const [isMainScrolling, setIsMainScrolling] = useState(false);
  const mainScrollRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const mainScrollTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  // AI panel open-state lives in a module-level store so it (and the chat inside)
  // survives client-side navigation instead of resetting on every page change.

  const isAiSidebarOpen = useAiChatStore((s) => s.isOpen);
  const toggleAiSidebar = useAiChatStore((s) => s.toggle);
  const closeAiSidebar = useAiChatStore((s) => s.close);

  useEffect(() => {
    if (!mainScrollRef.current || !contentRef.current) return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (window.matchMedia("(pointer: coarse)").matches) return;

    const wrapper = mainScrollRef.current;
    const content = contentRef.current;
    let cancelled = false;
    let lenis: { raf: (time: number) => void; destroy: () => void } | null = null;
    let rafId = 0;
    let stopTimer: ReturnType<typeof setTimeout> | null = null;
    let idleId: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let running = false;

    const stopRafSoon = () => {
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = setTimeout(() => {
        running = false;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
      }, 1600);
    };

    const startRaf = () => {
      if (!lenis || running) return;
      running = true;
      const raf = (time: number) => {
        if (!running || !lenis) return;
        lenis.raf(time);
        rafId = requestAnimationFrame(raf);
      };
      rafId = requestAnimationFrame(raf);
      stopRafSoon();
    };

    const initializeLenis = async () => {
      const { default: Lenis } = await import("lenis");
      if (cancelled) return;
      lenis = new Lenis({
        wrapper,
        content,
        duration: 0.9,
        wheelMultiplier: 0.9,
        touchMultiplier: 1,
        smoothWheel: true,
      });
    };

    if ("requestIdleCallback" in window) {
      idleId = window.requestIdleCallback(() => void initializeLenis(), { timeout: 1500 });
    } else {
      fallbackTimer = setTimeout(() => void initializeLenis(), 250);
    }

    wrapper.addEventListener("wheel", startRaf, { passive: true });
    wrapper.addEventListener("touchstart", startRaf, { passive: true });
    wrapper.addEventListener("keydown", startRaf);

    return () => {
      cancelled = true;
      wrapper.removeEventListener("wheel", startRaf);
      wrapper.removeEventListener("touchstart", startRaf);
      wrapper.removeEventListener("keydown", startRaf);
      if (idleId !== null) window.cancelIdleCallback(idleId);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (stopTimer) clearTimeout(stopTimer);
      if (rafId) cancelAnimationFrame(rafId);
      lenis?.destroy();
    };
  }, []);

  useEffect(() => {
    const handleMainScroll = () => {
      setIsMainScrolling(true);

      if (mainScrollTimeoutRef.current) {
        clearTimeout(mainScrollTimeoutRef.current);
      }

      mainScrollTimeoutRef.current = setTimeout(() => {
        setIsMainScrolling(false);
      }, 1000);
    };

    const mainScroll = mainScrollRef.current;
    if (mainScroll) {
      mainScroll.addEventListener("scroll", handleMainScroll);
    }

    return () => {
      if (mainScroll) {
        mainScroll.removeEventListener("scroll", handleMainScroll);
      }
      if (mainScrollTimeoutRef.current) {
        clearTimeout(mainScrollTimeoutRef.current);
      }
    };
  }, []);

  return (
    <div
      className={cn(
        "flex h-dvh min-h-[100dvh] min-w-0 flex-col overflow-hidden bg-background [--ai-sidebar-w:0px]",
        // Expose the AI sidebar's docked width at lg+ so fixed form action bars and
        // DemoTour shift beside the panel rather than sliding under it.
        isAiSidebarOpen && "lg:[--ai-sidebar-w:420px] xl:[--ai-sidebar-w:450px]",
      )}
    >
      <DemoBanner />
      <DashboardHeader
        companyName={companyName}
        dashboardTitle={dashboardTitle}
        pageName={pageName}
        breadcrumbs={breadcrumbs}
        userName={userName}
        userEmail={userEmail}
        userRole={userRole}
        onSignOut={async () => {
          console.log("[DashboardLayout] Sign out started, clearing state...");
          toast.success("Successfully signed out. Redirecting...");
          clearAllStores();
          console.log("[DashboardLayout] Invoking native signOut...");
          await new Promise((resolve) => setTimeout(resolve, 800)); // allow toast to be visible
          await signOut({ callbackUrl: isDemoMode() ? "/" : "/auth", redirect: true });
        }}
        onRefresh={effectiveOnRefresh}
        profilePath={profile}
        sidebarConfig={sections}
        onToggleAi={toggleAiSidebar}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
      />

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {(sections.length > 0 || (shouldFilterModules && !enabledModulesLoaded)) && (
          <DashboardSidebar
            sections={sections}
            isLoading={shouldFilterModules && !enabledModulesLoaded}
            isCollapsed={!isSidebarOpen}
            onToggleCollapse={() => setIsSidebarOpen(!isSidebarOpen)}
            onClose={() => setIsSidebarOpen(false)}
          />
        )}

        <main
          ref={mainScrollRef}
          className={cn(
            "relative min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain youtube-scrollbar bg-linear-to-br from-background via-background to-muted/10",
            isMainScrolling && "is-scrolling",
            className,
          )}
        >
          <DashboardBreadcrumbs items={resolvedBreadcrumbs} />

          <div
            ref={contentRef}
            className="min-w-0 w-full px-3 pt-2.5 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-4 sm:pt-3 md:px-6 lg:px-8"
          >
            {children}
          </div>
        </main>

        {isAiSidebarOpen && <AiSidebar onClose={closeAiSidebar} />}
      </div>
      {isDemoMode() && <DemoTour />}
    </div>
  );
}
