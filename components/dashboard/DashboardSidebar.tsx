import React, { useEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { motion } from 'framer-motion';
import { cn } from '@/lib/utils';
import { LucideIcon, ChevronLeft, ChevronRight } from 'lucide-react';
import { Separator } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export interface SidebarItem {
  title: string;
  href: string;
  icon: LucideIcon;
  badge?: string | number;
  disabled?: boolean;
}

export interface SidebarSection {
  title?: string;
  items: SidebarItem[];
}

interface DashboardSidebarProps {
  sections: SidebarSection[];
  isLoading?: boolean;
  className?: string;
  onClose?: () => void;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
}

export function DashboardSidebar({
  sections,
  isLoading = false,
  className,
  onClose,
  isCollapsed = false,
  onToggleCollapse,
}: DashboardSidebarProps) {
  const pathname = usePathname();
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // Restore scroll position on sections change (meaning a navigation completed and layout mounted)
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const savedPosition = sessionStorage.getItem("sidebar-scroll-position");
    if (savedPosition) {
      container.scrollTop = parseInt(savedPosition, 10);
      const t = setTimeout(() => {
        container.scrollTop = parseInt(savedPosition, 10);
      }, 100);
      return () => clearTimeout(t);
    }
  }, [sections]);

  // Track and save scroll position in sessionStorage on scroll events
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      sessionStorage.setItem("sidebar-scroll-position", container.scrollTop.toString());
    };

    container.addEventListener("scroll", handleScroll);
    return () => {
      container.removeEventListener("scroll", handleScroll);
    };
  }, []);

  return (
    <aside
      className={cn(
        "hidden lg:flex shrink-0 flex-col border-r border-border/50 bg-background transition-all duration-300",
        isCollapsed ? "w-16 pt-3 pb-4" : "w-56 py-4",
        className
      )}
    >
      <div className={cn("flex items-center shrink-0 mb-2", isCollapsed ? "w-full justify-center px-0" : "justify-end px-3")}>
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleCollapse}
          className={cn(
            "h-8 w-8 rounded-none text-muted-foreground hover:bg-accent/40 hover:text-foreground transition-colors flex items-center justify-center p-0",
            isCollapsed && "mx-auto"
          )}
          title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          {isCollapsed ? (
            <ChevronRight className="h-4 w-4 -ml-0.5" />
          ) : (
            <ChevronLeft className="h-4 w-4" />
          )}
        </Button>
      </div>

      <div ref={scrollContainerRef} className={cn("flex-1 w-full overflow-y-auto youtube-scrollbar flex flex-col gap-2", isCollapsed ? "pr-0" : "pr-1")}>
        {isLoading ? (
          <div aria-label="Loading navigation" aria-busy="true" className="w-full px-2 animate-pulse">
            {[0, 1, 2].map((group) => (
              <div key={group} className="mb-7 flex flex-col gap-3 px-4">
                {!isCollapsed && <div className="h-2 w-20 rounded bg-muted/60" />}
                {[0, 1, 2].slice(0, group === 0 ? 2 : 3).map((item) => (
                  <div key={item} className="flex h-9 items-center gap-3">
                    <div className="h-4 w-4 shrink-0 rounded bg-muted/60" />
                    {!isCollapsed && <div className="h-3 w-28 rounded bg-muted/60" />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : sections.map((section, sectionIndex) => (
          <div key={sectionIndex} className="w-full flex flex-col gap-1 px-1.5">
            {section.title && !isCollapsed && (
              <div className="mb-2 mt-3 first:mt-1 px-3 font-mono text-[10px] uppercase leading-none tracking-normal text-tertiary-foreground">
                {section.title}
              </div>
            )}
            {section.items.map((item) => {
              const isActive = pathname === item.href;
              const Icon = item.icon;

              return (
                <Link
                  key={item.href}
                  href={item.disabled ? "#" : item.href}
                  prefetch={true}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "relative group flex items-center transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isCollapsed ? "justify-center py-3" : "gap-2.5 px-3 py-2",
                    isActive ? "text-foreground" : "hover:bg-accent/50 text-muted-foreground hover:text-foreground",
                    item.disabled && "pointer-events-none opacity-40"
                  )}
                  title={isCollapsed ? item.title : undefined}
                >
                  {isActive && (
                    <motion.span
                      layoutId="sidebar-active-indicator"
                      className="absolute inset-0 bg-accent z-0"
                      transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
                    />
                  )}
                  <Icon
                    className={cn(
                      "h-4 w-4 transition-colors duration-150 shrink-0 relative z-10",
                      isActive
                        ? "text-foreground opacity-100"
                        : "text-muted-foreground group-hover:text-foreground"
                    )}
                  />

                  {!isCollapsed && (
                    <div className="flex min-w-0 flex-col relative z-10">
                      <span
                        className={cn(
                          "truncate font-mono text-[13px] leading-5 transition-colors duration-150",
                          isActive
                            ? "font-medium text-foreground"
                            : "text-muted-foreground group-hover:text-foreground"
                        )}
                      >
                        {item.title}
                      </span>

                      {item.badge && (
                        <Badge
                          className="mt-2 w-fit rounded-none border border-border bg-transparent text-[10px] text-foreground"
                        >
                          {item.badge}
                        </Badge>
                      )}
                    </div>
                  )}
                </Link>
              );
            })}
            {sectionIndex < sections.length - 1 && (
              <Separator className="my-3 bg-border/80" />
            )}
          </div>
        ))}
      </div>
    </aside>
  );
}
