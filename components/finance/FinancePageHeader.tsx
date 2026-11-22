'use client';

import { ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface FinancePageHeaderProps {
  title: string;
  description: string;
  category?: string;
  actions?: ReactNode;
  className?: string;
}

export function FinancePageHeader({
  title,
  description,
  category = "Finance",
  actions,
  className,
}: FinancePageHeaderProps) {
  return (
    <div className={cn('flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between', className)}>
      <div className="min-w-0">
        <p className="font-mono text-[11px] uppercase text-muted-foreground">{category}</p>
        <h1 className="mt-1 font-sans text-3xl tracking-[-0.05em] text-foreground break-words">
          {title}
        </h1>
        <p className="mt-1 font-mono text-sm text-muted-foreground max-w-2xl">
          {description}
        </p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}
