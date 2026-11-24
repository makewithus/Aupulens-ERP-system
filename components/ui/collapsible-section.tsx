"use client";

import React, { useState } from "react";
import { motion, AnimatePresence, MotionConfig } from "framer-motion";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

interface CollapsibleSectionProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  defaultOpen?: boolean;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
  headerClassName?: string;
  contentClassName?: string;
}

/**
 * Expand / collapse accordion matching UI Kit specification:
 * framer-motion · height auto over 250ms with cubic-bezier(0.16, 1, 0.3, 1).
 */
export function CollapsibleSection({
  title,
  subtitle,
  defaultOpen = false,
  isOpen: controlledOpen,
  onOpenChange,
  children,
  className,
  headerClassName,
  contentClassName,
}: CollapsibleSectionProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;

  const toggle = () => {
    const next = !open;
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <MotionConfig reducedMotion="user">
      <div className={cn("border border-border bg-card font-mono text-[13px] rounded-none", className)}>
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className={cn(
            "flex w-full items-center justify-between px-4 py-3 hover:bg-muted/40 transition-colors text-left cursor-pointer",
            headerClassName
          )}
        >
          <div className="flex flex-col min-w-0">
            <span className="font-medium text-foreground truncate">{title}</span>
            {subtitle && (
              <span className="text-[11px] text-muted-foreground mt-0.5">{subtitle}</span>
            )}
          </div>
          <motion.span
            animate={{ rotate: open ? 180 : 0 }}
            transition={{ duration: 0.2 }}
            className="shrink-0 ml-3"
          >
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          </motion.span>
        </button>

        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className={cn("border-t border-border px-4 py-3", contentClassName)}>
                {children}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}

