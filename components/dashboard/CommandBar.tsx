"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import { FINANCE_SEARCH_INDEX, roleAllowsFinanceSearch } from "@/config/navigation/financeSearchIndex";
import type { SidebarSection } from "@/components/dashboard/DashboardSidebar";
import { useAiChatStore } from "@/store/aiChatStore";
import { Search, Sparkles, ArrowRight, FileText } from "lucide-react";

interface QuickRecord {
  id: string;
  label: string;
  sublabel?: string;
  href: string;
  kind?: string;
}

const FINANCE_QUICK_ACTIONS: Array<{ id: string; label: string; href: string; hint: string; openAi?: boolean }> = [
  { id: "act-record", label: "Record transaction in natural language", href: "/finance/today", hint: "AGT-05" },
  { id: "act-ask", label: "Ask Aupulens (Cited Schedule III Q&A)", href: "/finance/today", openAi: true, hint: "AGT-06" },
  { id: "act-inbox", label: "Open Inbox & Bulk Decide Queue", href: "/inbox", hint: "PLT-10" },
  { id: "act-close", label: "Open Period Close Cockpit", href: "/finance/accounting/period-closing", hint: "AIN-03" },
  { id: "act-recon", label: "Bank Reconciliation Queue", href: "/finance/accounting/bank-reconciliation", hint: "AIN-02" },
  { id: "act-bills", label: "Vendor Bills Workspace", href: "/finance/bills", hint: "UI-07" },
];

export function CommandBar({ sidebarConfig, userRole }: { sidebarConfig?: SidebarSection[]; userRole?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<QuickRecord[]>([]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    const onCustomOpen = () => setOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("aupulens:open-command-bar", onCustomOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("aupulens:open-command-bar", onCustomOpen);
    };
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) {
      setRecords([]);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=6`, {
          signal: ctrl.signal,
        });
        if (!res.ok) return;
        const json = await res.json();
        const raw = Array.isArray(json.results) ? json.results : Array.isArray(json.items) ? json.items : [];
        setRecords(
          raw.slice(0, 6).map((r: any, idx: number) => ({
            id: String(r._id || r.id || idx),
            label: String(r.title || r.name || r.label || r.number || "Record"),
            sublabel: r.type || r.module || undefined,
            href: String(r.href || r.url || "/finance/today"),
            kind: r.type,
          })),
        );
      } catch {
        // Ignore abort
      }
    }, 150);

    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [open, query]);

  const navItems = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ title: string; href: string; section: string; keywords?: string[] }> = [];
    for (const sec of sidebarConfig ?? []) {
      for (const item of sec.items ?? []) {
        if (!item?.href || item.disabled || seen.has(item.href)) continue;
        seen.add(item.href);
        out.push({ title: item.title, href: item.href, section: sec.title ?? "Navigation" });
      }
    }
    if (roleAllowsFinanceSearch(userRole)) {
      for (const entry of FINANCE_SEARCH_INDEX) {
        if (seen.has(entry.href)) continue;
        seen.add(entry.href);
        out.push({ title: entry.title, href: entry.href, section: entry.section, keywords: entry.keywords });
      }
    }
    return out;
  }, [sidebarConfig, userRole]);

  const go = (href: string, openAi = false) => {
    setOpen(false);
    setQuery("");
    if (openAi) {
      useAiChatStore.getState().open();
      return;
    }
    router.push(href);
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Aupulens Global Command Bar"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[14vh] p-4"
    >
      <div className="w-full max-w-xl border border-border bg-card shadow-2xl overflow-hidden font-sans">
        <div className="flex items-center border-b border-border/60 px-3 gap-2">
          <Search className="h-4 w-4 text-muted-foreground shrink-0" />
          <Command.Input
            value={query}
            onValueChange={setQuery}
            placeholder="Jump to any page, record, or AI action... (Esc to close)"
            aria-label="Command palette search"
            className="h-11 w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="font-mono text-[10px] border border-border px-1.5 py-0.5 text-muted-foreground shrink-0">
            ESC
          </kbd>
        </div>

        <Command.List className="max-h-96 overflow-y-auto p-2 space-y-1">
          <Command.Empty className="py-8 text-center text-xs font-mono text-muted-foreground">
            No matching destinations or actions.
          </Command.Empty>

          {records.length > 0 && (
            <Command.Group heading="Records" className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
              {records.map((rec) => (
                <Command.Item
                  key={rec.id}
                  value={`${rec.label} ${rec.sublabel ?? ""}`}
                  onSelect={() => go(rec.href)}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-foreground cursor-pointer aria-selected:bg-accent"
                >
                  <span className="flex items-center gap-2 truncate">
                    <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate font-medium">{rec.label}</span>
                  </span>
                  {rec.sublabel && (
                    <span className="font-mono text-[10px] text-muted-foreground uppercase shrink-0">
                      {rec.sublabel}
                    </span>
                  )}
                </Command.Item>
              ))}
            </Command.Group>
          )}

          <Command.Group heading="AI Actions & Workflows" className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
            {FINANCE_QUICK_ACTIONS.map((act) => (
              <Command.Item
                key={act.id}
                value={`${act.label} ${act.hint}`}
                onSelect={() => go(act.href, act.openAi)}
                className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-foreground cursor-pointer aria-selected:bg-accent"
              >
                <span className="flex items-center gap-2">
                  <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span>{act.label}</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">{act.hint}</span>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group heading="Pages" className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
            {navItems.map((item) => (
              <Command.Item
                key={item.href}
                value={`${item.title} ${item.section} ${item.href} ${item.keywords?.join(" ") ?? ""}`}
                keywords={item.keywords}
                onSelect={() => go(item.href)}
                className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-foreground cursor-pointer aria-selected:bg-accent"
              >
                <span className="flex items-center gap-2">
                  <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
                  <span>{item.title}</span>
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">{item.section}</span>
              </Command.Item>
            ))}
          </Command.Group>
        </Command.List>
      </div>
    </Command.Dialog>
  );
}

