"use client";

import type { ReactNode } from "react";
import { Checkbox } from "@/components/ui/checkbox";

export interface ListViewColumn<T> {
  key: string;
  label: string;
  align?: "left" | "right";
  render: (row: T) => ReactNode;
}

export interface ListViewProps<T> {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  filters?: ReactNode;
  columns: Array<ListViewColumn<T>>;
  rows: T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  onToggleSelectAll?: () => void;
  bulkActions?: ReactNode;
  emptyTitle?: string;
  emptyDescription?: string;
  loading?: boolean;
}

/** Dense financial ListView with hairline borders, responsive scroll, and optional bulk selection. */
export function ListView<T>({
  title,
  subtitle,
  actions,
  filters,
  columns,
  rows,
  rowKey,
  onRowClick,
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  bulkActions,
  emptyTitle = "No records found",
  emptyDescription = "Adjust filters or create a new entry.",
  loading = false,
}: ListViewProps<T>) {
  const selectable = Boolean(onToggleSelect && selectedIds);
  const allSelected = selectable && rows.length > 0 && rows.every((r) => selectedIds?.has(rowKey(r)));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-sans text-xl font-semibold tracking-tight text-foreground">{title}</h1>
          {subtitle ? <p className="mt-1 font-sans text-sm text-muted-foreground">{subtitle}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>

      {filters ? <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">{filters}</div> : null}

      {selectable && selectedIds && selectedIds.size > 0 && bulkActions ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-muted/30 px-4 py-2 text-xs">
          <span className="font-mono tabular-nums text-foreground">{selectedIds.size} selected</span>
          <div className="flex flex-wrap items-center gap-2">{bulkActions}</div>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-none border border-border bg-card">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              {selectable ? (
                <th className="w-10 px-3 py-2.5">
                  <Checkbox checked={allSelected} onCheckedChange={() => onToggleSelectAll?.()} aria-label="Select all rows" />
                </th>
              ) : null}
              {columns.map((col) => (
                <th
                  key={col.key}
                  className={`px-4 py-2.5 font-medium ${col.align === "right" ? "text-right" : "text-left"}`}
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={columns.length + (selectable ? 1 : 0)} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  Loading records...
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (selectable ? 1 : 0)} className="px-4 py-10 text-center">
                  <p className="font-sans text-sm font-medium text-foreground">{emptyTitle}</p>
                  <p className="mt-1 font-sans text-xs text-muted-foreground">{emptyDescription}</p>
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const id = rowKey(row);
                return (
                  <tr
                    key={id}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    className={`border-b border-border/60 last:border-b-0 ${
                      onRowClick ? "cursor-pointer hover:bg-muted/30" : ""
                    }`}
                  >
                    {selectable ? (
                      <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <Checkbox
                          checked={selectedIds?.has(id) ?? false}
                          onCheckedChange={() => onToggleSelect?.(id)}
                          aria-label={`Select row ${id}`}
                        />
                      </td>
                    ) : null}
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`px-4 py-2.5 ${col.align === "right" ? "text-right font-mono tabular-nums" : ""}`}
                      >
                        {col.render(row)}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

