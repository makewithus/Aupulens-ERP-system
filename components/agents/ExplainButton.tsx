"use client";

import { useAiChatStore } from "@/store/aiChatStore";

/**
 * PLT-10 (CM03 p. 15): "Explain" on any figure opens Aupulens with the figure's query in the
 * input, for the user to send. The answer comes from Aupulens' tools, never from this component.
 */
export function ExplainButton({ query, label = "Explain", className = "" }: { query: string; label?: string; className?: string }) {
  const ask = useAiChatStore((s) => s.ask);
  return (
    <button
      type="button"
      onClick={() => ask(query)}
      aria-label={`${label}: ${query}`}
      className={`rounded-none border border-border px-2 py-0.5 font-mono text-[11px] uppercase text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${className}`}
    >
      {label}
    </button>
  );
}
