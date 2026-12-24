"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import { searchablePages } from "@/config/navigation/moduleMenus";
import { useEnabledModules } from "@/components/dashboard/hooks/useEnabledModules";
import { useAiChatStore } from "@/store/aiChatStore";
import { Search, Sparkles, ArrowRight, FileText } from "lucide-react";

interface QuickRecord {
  id: string;
  label: string;
  sublabel?: string;
  href: string;
  kind?: string;
}

const QUICK_ACTIONS: Array<{ id: string; label: string; href: string; hint: string }> = [
  { id: "act-record", label: "Record a transaction", href: "/finance/record", hint: "Record" },
  { id: "act-inbox", label: "Review what needs a decision", href: "/inbox", hint: "Inbox" },
  { id: "act-close", label: "Close a month", href: "/finance/accounting/period-closing", hint: "Close" },
  { id: "act-recon", label: "Match bank transactions", href: "/finance/accounting/bank-reconciliation", hint: "Bank" },
  { id: "act-bills", label: "Add a vendor bill", href: "/finance/bills", hint: "Bills" },
];

export function CommandBar({ userRole }: { userRole?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<QuickRecord[]>([]);
  const { enabledModules } = useEnabledModules(Boolean(userRole) && userRole !== "master-admin");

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
        const raw = (Array.isArray(json.data) ? json.data : []).filter((r: any) => r?.url);
        setRecords(
          raw.slice(0, 6).map((r: any, idx: number) => ({
            id: `${r.url}-${idx}`,
            label: String(r.title || "Record"),
            sublabel: r.type || undefined,
            href: String(r.url),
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

  const navItems = useMemo(() => searchablePages(userRole, enabledModules?.length ? enabledModules : null), [enabledModules, userRole]);
  const actions = QUICK_ACTIONS.filter((a) => navItems.some((p) => p.href === a.href));

  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const go = (href: string) => {
    close();
    router.push(href);
  };
  /** Opens the assistant with the typed question in its box; the person sends it. */
  const ask = () => {
    const q = query.trim();
    close();
    if (q) useAiChatStore.getState().ask(q);
    else useAiChatStore.getState().open();
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Ask, do or find anything"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[14vh] p-4"
    >
      <div className="w-full max-w-xl border border-border bg-card shadow-2xl overflow-hidden font-sans">
        <div className="flex items-center border-b border-border/60 px-3 gap-2">
          <Search className="h-4 w-4 text-muted-foreground shrink-0" />
          <Command.Input
            value={query}
            onValueChange={setQuery}
            placeholder="Ask, do or find anything"
            aria-label="Ask, do or find anything"
            className="h-11 w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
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
                  // The server already matched these, so the typed text is part of the value and the list never hides them.
                  value={`${query} ${rec.label} ${rec.id}`}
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

          <Command.Group heading="Do" className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
            {actions.map((act) => (
              <Command.Item
                key={act.id}
                value={`${act.label} ${act.hint}`}
                onSelect={() => go(act.href)}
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

          <Command.Group heading="Ask" forceMount className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
            <Command.Item
              forceMount
              value="ask aupulens"
              onSelect={ask}
              className="flex items-center gap-2 px-2.5 py-2 text-xs normal-case text-foreground cursor-pointer aria-selected:bg-accent"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{query.trim() ? `Ask Aupulens: ${query.trim()}` : "Ask Aupulens a question"}</span>
            </Command.Item>
          </Command.Group>
        </Command.List>
      </div>
    </Command.Dialog>
  );
}

