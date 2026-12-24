"use client";

import { toast } from "sonner";
import { useState, useRef, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { robotoMono } from "@/app/fonts";
import {
  DollarSign,
  ShoppingCart,
  Package,
  Factory,
  ShieldCheck,
  Users,
  Menu,
  ArrowLeft,
  FolderKanban,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { Logo } from "@/components/Logo";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { hrSidebarConfig } from "@/config/sidebar/hr";
import { crmSidebarConfig } from "@/config/sidebar/crm";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { useAuthStore, clearAllStores } from "@/store/authStore";
import { signOut } from "next-auth/react";
import { HeaderActions } from "./HeaderActions";
import { GlobalSearch } from "./GlobalSearch";
import { FINANCE_LANDING } from "@/lib/navigation/legacyRedirects";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { ModuleTabs } from "./ModuleTabs";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AppearanceMenu } from "./AppearanceMenu";
import { moduleForHref, normalizeModuleKey } from "@/lib/modules/visibility";
import { useEnabledModules } from "@/components/dashboard/hooks/useEnabledModules";
import { warmupWorkspace } from "@/lib/boot/warmupWorkspace";

// Master Admin Module Switching (Admin lives in UserNav menu rather than header tabs)
const MASTER_MODULES = [
  {
    id: "sales",
    title: "Sales",
    icon: ShoppingCart,
    config: salesSidebarConfig,
    // Selecting the module jumps straight into its tabbed interface
    // (Customers selected) instead of just previewing the sidebar sections.
    landingHref: "/sales/customers",
  },
  {
    id: "finance",
    title: "Finance",
    icon: DollarSign,
    config: financeSidebarConfig,
    // COA-10 (PRD §67.6): Finance opens on Today, the work queue, not on the chart.
    landingHref: FINANCE_LANDING,
  },
  {
    id: "inventory",
    title: "Inventory",
    icon: Package,
    config: inventorySidebarConfig,
  },
  {
    id: "manufacturing",
    title: "Manufacturing",
    icon: Factory,
    config: manufacturingSidebarConfig,
  },
  {
    id: "hr",
    title: "HR",
    icon: Users,
    config: hrSidebarConfig,
  },
  {
    id: "crm",
    title: "CRM",
    icon: Users,
    config: crmSidebarConfig,
  },
  {
    id: "projects",
    moduleKey: "project",
    title: "Projects",
    icon: FolderKanban,
    config: projectsSidebarConfig,
  },
];

const MODULES = [
  {
    id: "sales",
    title: "Sales",
    href: "/sales/dashboard",
  },
  {
    id: "finance",
    title: "Finance",
    href: "/finance/summary",
  },
  {
    id: "inventory",
    title: "Inventory",
    href: "/inventory/dashboard",
  },
  {
    id: "manufacturing",
    title: "Manufacturing",
    href: "/manufacturing/dashboard",
  },
  {
    id: "hr",
    title: "HR",
    href: "/hr/dashboard",
  },
  {
    id: "crm",
    title: "CRM",
    href: "/crm/dashboard",
  },
  {
    id: "projects",
    moduleKey: "project",
    title: "Projects",
    href: "/projects",
  },
];

function moduleEntitlementKey(module: { id: string; moduleKey?: string }) {
  return normalizeModuleKey(module.moduleKey ?? module.id) ?? "admin";
}

interface BreadcrumbItem {
  label: string;
  href?: string;
}

export type { BreadcrumbItem };

interface SidebarItem {
  title: string;
  href: string;
  icon?: any;
}

interface SidebarSection {
  title?: string;
  items: SidebarItem[];
}

interface DashboardHeaderProps {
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
  sidebarConfig?: SidebarSection[];
  onToggleAi?: () => void;
  isSidebarOpen?: boolean;
  onToggleSidebar?: () => void;
}

export function DashboardHeader({
  companyName = "Aupulens",
  dashboardTitle = "Dashboard",
  pageName,
  breadcrumbs,
  userName,
  userEmail,
  userRole,
  onSignOut,
  onRefresh,
  className,
  profilePath,
  sidebarConfig = [],
  onToggleAi,
  isSidebarOpen = true,
  onToggleSidebar,
}: DashboardHeaderProps) {
  const router = useRouter();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [drawerTop, setDrawerTop] = useState(57);
  const headerRef = useRef<HTMLElement | null>(null);

  const { user } = useAuthStore();
  
  const activeUserRole = userRole || user?.role;
  const shouldFilterModules = activeUserRole === "admin";
  const { enabledModules, loaded: enabledModulesLoaded } = useEnabledModules(shouldFilterModules);

  const handleSignOut = async () => {
    console.log("[DashboardHeader] Sign out triggered");
    toast.success("Successfully signed out. Redirecting...");
    // 1. If a parent (DashboardLayout) provided a sign-out handler, use it
    if (onSignOut) {
      console.log("[DashboardHeader] Using onSignOut prop");
      await onSignOut();
      return;
    }

    // 2. Fallback: Default native sign out behavior
    console.log("[DashboardHeader] Using native signOut fallback");
    clearAllStores();
    await new Promise((resolve) => setTimeout(resolve, 800)); // allow toast to be visible
    await signOut({ callbackUrl: "/auth" });
  };

  const pathname = usePathname();
  const allPages = sidebarConfig.flatMap((section) =>
    section.items.map((item) => ({
      title: item.title,
      href: item.href,
      section: section.title,
      icon: item.icon,
    })),
  );

  // Close mobile nav when clicking outside or pressing Escape
  const mobileNavRef = useRef<HTMLDivElement | null>(null);
  const mobileToggleRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const handleClickOutsideMobile = (event: MouseEvent) => {
      if (
        mobileNavRef.current &&
        !mobileNavRef.current.contains(event.target as Node) &&
        !mobileToggleRef.current?.contains(event.target as Node)
      ) {
        setIsMobileNavOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutsideMobile);
    return () =>
      document.removeEventListener("mousedown", handleClickOutsideMobile);
  }, []);

  useEffect(() => {
    if (!isMobileNavOpen) return;
    const updateTop = () => {
      const bottom = headerRef.current?.getBoundingClientRect().bottom;
      if (typeof bottom === "number" && bottom > 0) setDrawerTop(Math.round(bottom));
    };
    updateTop();
    window.addEventListener("resize", updateTop);
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsMobileNavOpen(false);
      }
    };
    document.addEventListener("keydown", handleEscape);
    return () => {
      window.removeEventListener("resize", updateTop);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isMobileNavOpen]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      if (onRefresh) await onRefresh();
      router.refresh();
    } finally {
      setTimeout(() => setIsRefreshing(false), 500);
    }
  };

  const handleBack = () => {
    try {
      if (typeof window !== "undefined" && window.history.state && typeof window.history.state.idx === "number" && window.history.state.idx > 0) {
        router.back();
      } else {
        const activeMod = MODULES.find((m) => pathname.startsWith(`/${m.id}`))?.id;
        router.push(activeMod ? `/${activeMod}/dashboard` : "/admin/dashboard");
      }
    } catch {
      router.push("/admin/dashboard");
    }
  };

  // Simplified header left content: Logo, Module dropdown, and top-level links
  const [isModuleOpen, setIsModuleOpen] = useState(false);
  const moduleRef = useRef<HTMLDivElement | null>(null);
  const [openSectionIndex, setOpenSectionIndex] = useState<number | null>(null);

  // New state for top-level dropdowns
  const [activeDropdown, setActiveDropdown] = useState<number | null>(null);
  const dropdownRefs = useRef<(HTMLDivElement | null)[]>([]);

  const [previewModuleId, setPreviewModuleId] = useState<string | null>(null);

  const visibleModules = useMemo(() => {
    if (!shouldFilterModules) return MODULES;
    if (!enabledModulesLoaded) return [];
    if (!enabledModules || enabledModules.length === 0) return MODULES;
    return MODULES.filter((module) => enabledModules.includes(moduleEntitlementKey(module)));
  }, [enabledModules, enabledModulesLoaded, shouldFilterModules]);

  const visibleMasterModules = useMemo(() => {
    if (!shouldFilterModules) return MASTER_MODULES;
    if (!enabledModulesLoaded) return [];
    if (!enabledModules || enabledModules.length === 0) return MASTER_MODULES;
    return MASTER_MODULES.filter((module) => enabledModules.includes(moduleEntitlementKey(module)));
  }, [enabledModules, enabledModulesLoaded, shouldFilterModules]);

  const currentRouteModuleId = useMemo(() => {
    const currentMod = visibleMasterModules.find(
      (m) =>
        dashboardTitle?.toLowerCase().includes(m.id) ||
        pathname.includes(`/${m.id}`),
    );
    return currentMod?.id ?? null;
  }, [dashboardTitle, pathname, visibleMasterModules]);

  // Initialize preview module only when the active route maps to a header module
  useEffect(() => {
    if (activeUserRole === "master-admin" || activeUserRole === "admin") {
      if (visibleMasterModules.length === 0) {
        setPreviewModuleId(null);
        return;
      }
      setPreviewModuleId(currentRouteModuleId);
    }
  }, [activeUserRole, currentRouteModuleId, visibleMasterModules]);

  useEffect(() => {
    if (activeUserRole !== "admin" || !previewModuleId || !visibleMasterModules.length) return;
    if (!visibleMasterModules.some((module) => module.id === previewModuleId)) {
      setPreviewModuleId(currentRouteModuleId);
    }
  }, [activeUserRole, currentRouteModuleId, previewModuleId, visibleMasterModules]);

  const currentPreviewConfig =
    previewModuleId && previewModuleId !== currentRouteModuleId
      ? (visibleMasterModules.find((m) => m.id === previewModuleId)?.config || sidebarConfig)
      : (sidebarConfig.length > 0
          ? sidebarConfig
          : (visibleMasterModules.find((m) => m.id === previewModuleId)?.config || []));

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (moduleRef.current && !moduleRef.current.contains(e.target as Node)) {
        setIsModuleOpen(false);
      }
      // Close top-level dropdowns when clicking outside
      if (
        !dropdownRefs.current.some((ref) => ref?.contains(e.target as Node))
      ) {
        setActiveDropdown(null);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  const activeModule =
    visibleModules.find((m) => pathname.startsWith(`/${m.id}`))?.id ?? "";

  useEffect(() => {
    if (!activeUserRole) return;
    if (shouldFilterModules && !enabledModulesLoaded) return;
    const timer = window.setTimeout(() => {
      void warmupWorkspace({
        role: activeUserRole,
        router,
        enabledModules: shouldFilterModules ? enabledModules : undefined,
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [activeUserRole, enabledModules, enabledModulesLoaded, router, shouldFilterModules]);

  return (
    <header
      ref={headerRef}
      className={cn(
        "sticky top-0 z-50 backdrop-blur-xl bg-background/80 border-b border-border/40 shadow-sm",
        robotoMono.className,
        "supports-backdrop-filter:bg-background/60",
        className,
      )}
    >
      <div className="px-3 sm:px-4 lg:px-6 xl:px-8">
        <div className="flex min-w-0 items-center justify-between gap-0 py-2 sm:h-20 sm:gap-2 sm:py-0">
          {/* LEFT SECTION: logo + module + top links */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5 lg:gap-3 xl:gap-5">
            {/* Mobile navigation is the primary route switcher below lg. */}
            <div className="shrink-0 lg:hidden">
              <Button
                ref={mobileToggleRef}
                size="icon"
                variant="ghost"
                onClick={() => setIsMobileNavOpen((open) => !open)}
                aria-label={isMobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
                aria-expanded={isMobileNavOpen}
                title={isMobileNavOpen ? "Close navigation menu" : "Open menu"}
                className="h-10 w-10 rounded-none"
              >
                <Menu className="h-5 w-5" />
              </Button>
            </div>

            {/* Company Logo + Name */}
            <Link href="/" aria-label="Aupulens home" className="flex shrink-0 items-center gap-2 sm:gap-3 group cursor-pointer">
              <Logo
                width={125}
                height={32}
                priority
                className="h-7 w-[110px] object-contain transition-all duration-300 sm:h-8 sm:w-[125px]"
              />
            </Link>

            {/* Minimal borderless Back navigation cue integrated cleanly with the header rail */}
            <div className="hidden sm:flex shrink-0 items-center border-l border-border/50 pl-2.5 xl:pl-3.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={handleBack}
                aria-label="Go back to previous page"
                title="Go back to previous page"
                className="group inline-flex h-8 w-8 lg:w-8 xl:w-auto shrink-0 items-center justify-center gap-1.5 rounded-none px-0 sm:px-1.5 lg:px-0 xl:px-2 font-mono text-xs tracking-wide text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground focus-visible:text-foreground"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-hover:-translate-x-0.5" />
                <span className="hidden sm:inline lg:hidden xl:inline">Back</span>
              </Button>
            </div>

            {/* Module Dropdown and Top-Links (desktop) - superseded by ModuleTabs below */}
            {/* <div className="hidden lg:flex items-center gap-1">
              {(activeUserRole === "master-admin" || activeUserRole === "admin") ? (
                MASTER_MODULES.map((m, index) => {
                  const isDropdownActive = activeDropdown === index;
                  return (
                    <div
                      key={m.id}
                      className="relative"
                      ref={(el) => {
                        dropdownRefs.current[index] = el;
                      }}
                    >
                      <button
                        onClick={() => setActiveDropdown(isDropdownActive ? null : index)}
                        className={cn(
                          "flex items-center gap-1 px-2 xl:px-3 py-1.5 rounded-none transition-all text-[10px] xl:text-[11px] border-r border-primary/20 shadow-sm tracking-widest",
                          isDropdownActive
                            ? "bg-primary/10 text-primary border-primary/40"
                            : "bg-primary/5 text-primary/80 hover:bg-primary/10 hover:text-primary"
                        )}
                      >
                        <m.icon className="h-3 w-3 xl:h-3.5 xl:w-3.5 opacity-70" />
                        <span>{m.title}</span>
                        <ChevronDown
                          className={cn(
                            "h-3 w-3 opacity-50 transition-transform duration-200",
                            isDropdownActive && "rotate-180"
                          )}
                        />
                      </button>

                      {isDropdownActive && (
                        <div
                          className="absolute left-0 top-full mt-2 w-[320px] rounded-none border-2 border-primary/20 bg-popover text-popover-foreground p-3 z-50 transform-gpu transition-all duration-300 ease-out origin-top-left shadow-2xl overflow-hidden max-h-[70vh] overflow-y-auto youtube-scrollbar"
                        >
                          {m.config.map((section, si) => (
                            <div key={si} className="mb-3 last:mb-0">
                              {section.title && (
                                <div className="text-[10px] font-black tracking-widest uppercase text-muted-foreground px-2 mb-1">
                                  {section.title}
                                </div>
                              )}
                              <div className="grid grid-cols-1 gap-0.5">
                                {section.items.map((it: any) => (
                                  <button
                                    key={it.href}
                                    onClick={() => {
                                      setActiveDropdown(null);
                                      router.push(it.href);
                                    }}
                                    className="w-full text-left px-2 py-1.5 rounded-none hover:bg-primary/5 hover:text-primary transition duration-150 flex items-center gap-2.5 text-xs text-foreground/80 tracking-wider"
                                  >
                                    {it.icon && (
                                      <it.icon className="h-3.5 w-3.5 text-muted-foreground/60" />
                                    )}
                                    <span className="truncate">{it.title}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                sidebarConfig.length > 0 && (
                  <div className="relative" ref={moduleRef}>
                    <button
                      onClick={() => setIsModuleOpen(!isModuleOpen)}
                      className="flex items-center gap-2 px-4 py-1.5 rounded-none bg-primary/5 hover:bg-primary/10 transition-all text-[11px] font-black border-r border-primary/20 shadow-sm uppercase tracking-widest text-primary"
                    >
                      {dashboardTitle || "MODULE"}
                      <ChevronDown className="h-3.5 w-3.5 opacity-50" />
                    </button>

                    {isModuleOpen && (
                      <div className="absolute left-0 top-full mt-2 w-[320px] rounded-none border-2 border-primary/20 bg-popover text-popover-foreground p-3 z-50 transform-gpu shadow-2xl overflow-hidden max-h-[70vh] overflow-y-auto youtube-scrollbar">
                        {sidebarConfig.map((section, si) => (
                          <div key={si} className="mb-3 last:mb-0">
                            {section.title && (
                              <div className="text-[10px] font-black tracking-widest uppercase text-muted-foreground px-2 mb-1">
                                {section.title}
                              </div>
                            )}
                            <div className="grid grid-cols-1 gap-0.5">
                              {section.items.map((it: any) => (
                                <button
                                  key={it.href}
                                  onClick={() => {
                                    setIsModuleOpen(false);
                                    router.push(it.href);
                                  }}
                                  className="w-full text-left px-2 py-1.5 rounded-none hover:bg-primary/5 hover:text-primary transition duration-150 flex items-center gap-2.5 text-xs text-foreground/80 uppercase tracking-wider"
                                >
                                  {it.icon && (
                                    <it.icon className="h-3.5 w-3.5 text-muted-foreground/60" />
                                  )}
                                  <span className="truncate">{it.title}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              )}
            </div> */}

            {(activeUserRole === "master-admin" ||
              activeUserRole === "admin") && (
              <ModuleTabs
                modules={visibleModules}
                activeModule={activeModule}
                isLoading={shouldFilterModules && !enabledModulesLoaded}
                onNavigate={(href) => router.push(href)}
                onPrefetch={(href) => router.prefetch(href)}
              />
            )}
          </div>

          {/* RIGHT SECTION */}
          <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
            <GlobalSearch sidebarConfig={sidebarConfig} userRole={activeUserRole} />

            <div className="hidden sm:block"><WorkspaceSwitcher /></div>

            <HeaderActions
              isRefreshing={isRefreshing}
              onRefresh={handleRefresh}
              onToggleAi={onToggleAi}
              userName={userName}
              userEmail={userEmail}
              userRole={userRole}
              profilePath={profilePath}
              adminHref={
                activeUserRole === "master-admin" || activeUserRole === "admin"
                  ? "/admin/dashboard"
                  : undefined
              }
              onSignOut={handleSignOut}
            />

            <div className="flex items-center gap-0.5 sm:gap-1">
              <AppearanceMenu />
              <div className="hover:scale-105 transition-transform duration-200">
                <ThemeToggle />
              </div>
            </div>

          </div>
        </div>
      </div>

      {/* Bottom gradient line */}
      <div className="absolute bottom-0 left-0 right-0 h-px bg-linear-to-r from-transparent via-primary/20 to-transparent" />
      {/* Mobile nav overlay - portaled to body so header backdrop-filter never clips backdrop or lets <main> overlap */}
      {isMobileNavOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              className="lg:hidden fixed inset-x-0 bottom-0 bg-black/60 z-[55] backdrop-blur-xs animate-in fade-in duration-200"
              style={{ top: drawerTop }}
              onClick={() => setIsMobileNavOpen(false)}
              aria-hidden="true"
            />
            <div
              ref={mobileNavRef}
              style={{ top: drawerTop, maxHeight: `calc(100dvh - ${drawerTop}px)` }}
              className={cn(
                "lg:hidden fixed inset-x-0 z-[56] overflow-y-auto border-t border-border/40 bg-background p-3 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl",
                robotoMono.className,
              )}
            >
              <div className="mb-3 sm:hidden">
                <WorkspaceSwitcher mobileFullWidth />
              </div>
              {(activeUserRole === "master-admin" || activeUserRole === "admin") &&
                visibleMasterModules.length > 0 && (
                <div className="mb-4 pb-4 border-b border-border/50">
                  <div className="text-xs text-muted-foreground uppercase tracking-widest mb-2 px-2">
                    Modules
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {visibleMasterModules.map((m) => (
                      <button
                        key={m.id}
                        onClick={() => {
                          setPreviewModuleId(m.id);
                          if (m.landingHref) {
                            setIsMobileNavOpen(false);
                            router.push(m.landingHref);
                          }
                        }}
                        className={cn(
                          "flex flex-col items-center justify-center p-2 rounded border transition-all",
                          previewModuleId === m.id
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border/40 bg-muted/20 text-muted-foreground hover:bg-muted/50"
                        )}
                      >
                        <m.icon className="h-5 w-5 mb-1" />
                        <span className="text-[10px] font-semibold uppercase">{m.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(activeUserRole === "master-admin" || activeUserRole === "admin"
                ? currentPreviewConfig
                : sidebarConfig
              ).map((section, si) => (
                <div key={si} className={cn("mb-3", (section as any).pinned && "mt-4 border-t border-border/50 pt-3")}>
                  {section.title && (
                    <div className="text-xs text-muted-foreground uppercase tracking-widest mb-2 px-2">
                      {section.title}
                    </div>
                  )}
                  <div className="flex flex-col gap-1">
                    {section.items.map((it: any) => {
                      const Icon = it.icon;
                      return (
                        <button
                          key={it.href}
                          onClick={() => {
                            setIsMobileNavOpen(false);
                            router.push(it.href);
                          }}
                          className="flex items-center gap-3 text-left px-3 py-2 rounded-none text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                        >
                          {Icon && <Icon className="h-4 w-4" />}
                          <span className="truncate">{it.title}</span>
                          {it.badge && (
                            <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground font-semibold">
                              {it.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </>,
          document.body,
        )}
    </header>
  );
}
