"use client";

import { motion } from "framer-motion";
import { cn } from "@/lib/utils";

interface Module {
  id: string;
  title: string;
  href: string;
}

interface ModuleTabsProps {
  modules: Module[];
  activeModule: string;
  onNavigate: (href: string) => void;
  onPrefetch?: (href: string) => void;
  isLoading?: boolean;
}

export function ModuleTabs({
  modules,
  activeModule,
  onNavigate,
  onPrefetch,
  isLoading = false,
}: ModuleTabsProps) {
  return (
    <nav aria-label="Modules" aria-busy={isLoading} className="hidden lg:flex min-w-0 shrink items-center gap-3 xl:gap-4 2xl:gap-6 lg:ml-1 xl:ml-2 2xl:ml-6 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {isLoading ? (
        <div aria-label="Loading modules" className="flex items-center gap-5 animate-pulse">
          {[0, 1, 2, 3].map((item) => <span key={item} className="h-3 w-14 rounded bg-muted/60" />)}
        </div>
      ) : modules.map((module) => {
        const isActive = module.id === activeModule;

        return (
          <button
            key={module.id}
            type="button"
            aria-current={isActive ? "true" : undefined}
            onClick={() => onNavigate(module.href)}
            onMouseEnter={() => onPrefetch?.(module.href)}
            onFocus={() => onPrefetch?.(module.href)}
            className={cn(
              "group relative flex shrink-0 whitespace-nowrap items-center py-3 transition-all duration-300 cursor-pointer",
              isActive
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <span
              className={cn(
                "relative text-[13px] xl:text-[14px] font-medium tracking-[-0.04em] transition-all duration-300",
                isActive
                  ? "opacity-100 font-semibold"
                  : "opacity-100 group-hover:opacity-100"
              )}
            >
              {module.title}
            </span>

            {isActive && (
              <motion.div
                layoutId="module-indicator"
                className="absolute bottom-2 left-0 right-0 mx-auto h-[2px] w-full rounded-full bg-primary"
                transition={{
                  type: "spring",
                  stiffness: 450,
                  damping: 36,
                  mass: 0.7,
                }}
              />
            )}
          </button>
        );
      })}
    </nav>
  );
}
