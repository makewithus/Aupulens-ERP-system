"use client";

import React from "react";
import { motion, MotionConfig } from "framer-motion";
import { cn } from "@/lib/utils";

/**
 * Exact golden spring physics from UI Kit: ModuleTabs spring
 * stiffness: 450, damping: 36, mass: 0.7
 */
export const UI_KIT_SPRING = {
  type: "spring" as const,
  stiffness: 450,
  damping: 36,
  mass: 0.7,
};

interface SlidingIndicatorProps {
  layoutId: string;
  className?: string;
}

export function SlidingIndicator({ layoutId, className }: SlidingIndicatorProps) {
  return (
    <motion.span
      layoutId={layoutId}
      className={cn("absolute inset-x-0 bottom-0 h-[2px] bg-primary", className)}
      transition={UI_KIT_SPRING}
    />
  );
}

export interface SlidingTabItem {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  badge?: string | number;
}

interface SlidingTabsProps {
  tabs: SlidingTabItem[];
  activeTab: string;
  onChange: (id: string) => void;
  layoutId?: string;
  className?: string;
  variant?: "underline" | "pill";
}

export function SlidingTabs({
  tabs,
  activeTab,
  onChange,
  layoutId = "sliding-tabs-indicator",
  className,
  variant = "underline",
}: SlidingTabsProps) {
  return (
    <MotionConfig reducedMotion="user">
      <div
        role="tablist"
        className={cn(
          "inline-flex font-mono text-[11px] sm:text-xs select-none",
          variant === "underline" ? "border-b border-border gap-1" : "border border-border p-0.5 bg-muted/40 gap-0.5",
          className
        )}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab;
          const Icon = tab.icon;

          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onChange(tab.id)}
              className={cn(
                "relative px-3 py-1.5 transition-colors cursor-pointer flex items-center gap-1.5 z-10",
                variant === "pill" && "rounded-none",
                isActive
                  ? "text-foreground font-medium"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {isActive && (
                variant === "underline" ? (
                  <motion.span
                    layoutId={layoutId}
                    className="absolute inset-x-0 bottom-0 h-[2px] bg-primary"
                    transition={UI_KIT_SPRING}
                  />
                ) : (
                  <motion.span
                    layoutId={layoutId}
                    className="absolute inset-0 bg-card shadow-xs -z-10"
                    transition={UI_KIT_SPRING}
                  />
                )
              )}
              {Icon && <Icon className="h-3.5 w-3.5" />}
              <span>{tab.label}</span>
              {tab.badge !== undefined && (
                <span className="text-[10px] px-1 py-0.2 bg-muted/80 rounded border border-border">
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </MotionConfig>
  );
}

