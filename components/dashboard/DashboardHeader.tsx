"use client";

import { toast } from "sonner";
import { useState, useRef, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { Menu } from "lucide-react";
import { signOut } from "next-auth/react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { robotoMono } from "@/app/fonts";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { headerModules } from "@/config/navigation/moduleMenus";
import { useEnabledModules } from "@/components/dashboard/hooks/useEnabledModules";
import { warmupWorkspace } from "@/lib/boot/warmupWorkspace";
import { isAdminRole } from "@/lib/navigation/roleAccess";
import { cn } from "@/lib/utils";
import { useAuthStore, clearAllStores } from "@/store/authStore";
import { AskBar, isModuleHome } from "./AskBar";
import type { SidebarSection } from "./DashboardSidebar";
import { ModuleTabs } from "./ModuleTabs";
import { UserNav } from "./UserNav";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

/** Today is the shared work queue: approvals, exceptions and alerts from every module. */
const TODAY = { id: "today", title: "Today", href: "/inbox" };

interface DashboardHeaderProps {
  userName?: string;
  userEmail?: string;
  userRole?: string;
  onSignOut?: () => void | Promise<void>;
  className?: string;
  profilePath?: string;
  sidebarConfig?: SidebarSection[];
}

/** NAV-03: the one header for every module. Logo, Today, permitted modules, the search bar, avatar. */
export function DashboardHeader({ userName, userEmail, userRole, onSignOut, className, profilePath, sidebarConfig = [] }: DashboardHeaderProps) {
  const router = useRouter();
  const pathname = usePathname() ?? "";
  const { user } = useAuthStore();
  const role = userRole || user?.role;
  const limited = Boolean(role) && role !== "master-admin";
  const { enabledModules, loaded } = useEnabledModules(limited);

  const modules = useMemo(
    () => (limited && !loaded ? [] : headerModules(role, enabledModules?.length ? enabledModules : null)),
    [enabledModules, limited, loaded, role],
  );
  const tabs = [TODAY, ...modules];
  const activeModule = pathname === TODAY.href ? TODAY.id : (modules.find((m) => pathname === `/${m.id}` || pathname.startsWith(`/${m.id}/`))?.id ?? "");
  const onHome = isModuleHome(pathname);

  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [drawerTop, setDrawerTop] = useState(57);
  const headerRef = useRef<HTMLElement | null>(null);
  const mobileNavRef = useRef<HTMLDivElement | null>(null);
  const mobileToggleRef = useRef<HTMLButtonElement | null>(null);

  const handleSignOut = async () => {
    if (onSignOut) {
      await onSignOut();
      return;
    }
    toast.success("Successfully signed out. Redirecting...");
    clearAllStores();
    await new Promise((resolve) => setTimeout(resolve, 800)); // allow toast to be visible
    await signOut({ callbackUrl: "/auth" });
  };

  // Close the mobile menu on an outside click or Escape.
  useEffect(() => {
    if (!isMobileNavOpen) return;
    const updateTop = () => {
      const bottom = headerRef.current?.getBoundingClientRect().bottom;
      if (typeof bottom === "number" && bottom > 0) setDrawerTop(Math.round(bottom));
    };
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!mobileNavRef.current?.contains(target) && !mobileToggleRef.current?.contains(target)) setIsMobileNavOpen(false);
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsMobileNavOpen(false);
    };
    updateTop();
    window.addEventListener("resize", updateTop);
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      window.removeEventListener("resize", updateTop);
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isMobileNavOpen]);

  useEffect(() => {
    if (!role || (limited && !loaded)) return;
    const timer = window.setTimeout(() => {
      void warmupWorkspace({ role, router, enabledModules: limited ? enabledModules : undefined });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [role, enabledModules, loaded, router, limited]);

  const goFromMobile = (href: string) => {
    setIsMobileNavOpen(false);
    router.push(href);
  };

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
      <div className="flex min-w-0 items-center gap-2 px-3 py-2 sm:h-16 sm:gap-3 sm:px-4 sm:py-0 lg:gap-4 lg:px-6 xl:px-8">
        <Button
          ref={mobileToggleRef}
          size="icon"
          variant="ghost"
          onClick={() => setIsMobileNavOpen((open) => !open)}
          aria-label={isMobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
          aria-expanded={isMobileNavOpen}
          className="h-10 w-10 shrink-0 rounded-none lg:hidden"
        >
          <Menu className="h-5 w-5" />
        </Button>

        <Link href="/" aria-label="Aupulens home" className="flex shrink-0 items-center">
          <Logo width={125} height={32} priority className="h-7 w-[110px] object-contain sm:h-8 sm:w-[125px]" />
        </Link>

        <ModuleTabs
          modules={tabs}
          activeModule={activeModule}
          isLoading={limited && !loaded}
          onNavigate={(href) => router.push(href)}
          onPrefetch={(href) => router.prefetch(href)}
        />

        <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:gap-2">
          {onHome ? <AskBar icon /> : <AskBar className="w-full max-w-xl" />}
          {/* Renders nothing unless the person has more than one company. */}
          <div className="hidden shrink-0 sm:block"><WorkspaceSwitcher /></div>
          <UserNav
            userName={userName || user?.name || "User"}
            userEmail={userEmail}
            userRole={userRole}
            onSignOut={handleSignOut}
            profilePath={profilePath}
            adminHref={isAdminRole(role) ? "/admin/dashboard" : undefined}
          />
        </div>
      </div>

      {/* Portaled to body so the header's backdrop-filter never clips it. */}
      {isMobileNavOpen &&
        createPortal(
          <>
            <div
              className="lg:hidden fixed inset-x-0 bottom-0 bg-black/60 z-[55] backdrop-blur-xs animate-in fade-in duration-200"
              style={{ top: drawerTop }}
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
              <div className="mb-3 sm:hidden"><WorkspaceSwitcher mobileFullWidth /></div>
              <nav aria-label="Modules" className="mb-4 grid grid-cols-3 gap-2 border-b border-border/50 pb-4">
                {tabs.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => goFromMobile(m.href)}
                    aria-current={m.id === activeModule ? "true" : undefined}
                    className={cn(
                      "border p-2 text-xs transition-colors",
                      m.id === activeModule ? "border-foreground bg-accent text-foreground" : "border-border/40 text-muted-foreground hover:bg-muted/50",
                    )}
                  >
                    {m.title}
                  </button>
                ))}
              </nav>
              {sidebarConfig.map((section, si) => (
                <div key={section.title ?? si} className={cn("mb-3", section.pinned && "mt-4 border-t border-border/50 pt-3")}>
                  {section.title && <div className="mb-2 px-2 text-xs text-muted-foreground">{section.title}</div>}
                  <div className="flex flex-col gap-1">
                    {section.items.map(({ href, title, icon: Icon }) => (
                      <button
                        key={href}
                        type="button"
                        onClick={() => goFromMobile(href)}
                        className="flex items-center gap-3 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                      >
                        <Icon className="h-4 w-4" />
                        <span className="truncate">{title}</span>
                      </button>
                    ))}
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
