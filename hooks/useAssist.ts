"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface UseAssistSuggestion {
  accountId: string;
  accountCode: string;
  accountName: string;
  tdsSection?: string;
  hsnSacCode?: string;
  confidence: number;
  source: string;
  reason: string;
}

export function useAssist(
  form: "bill" | "expense" | "journal",
  params: {
    description?: string;
    vendorId?: string;
    vendorName?: string;
    gstin?: string;
    amount?: number;
    enabled?: boolean;
  },
) {
  const [suggestion, setSuggestion] = useState<UseAssistSuggestion | null>(null);
  const [suggestions, setSuggestions] = useState<UseAssistSuggestion[]>([]);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string>("");
  const abortRef = useRef<AbortController | null>(null);

  const queryKey = `${form}:${params.vendorId ?? ""}:${params.vendorName ?? ""}:${params.description ?? ""}`;

  useEffect(() => {
    const enabled = params.enabled !== false;
    const hasSignal =
      (params.description?.trim().length ?? 0) >= 3 ||
      (params.vendorName?.trim().length ?? 0) >= 3 ||
      Boolean(params.vendorId);

    if (!enabled || !hasSignal || queryKey === dismissedKey) {
      return;
    }

    const handle = setTimeout(async () => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      try {
        setLoading(true);
        const res = await fetch("/api/assist", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({
            form,
            description: params.description,
            vendorId: params.vendorId,
            vendorName: params.vendorName,
            gstin: params.gstin,
            amount: params.amount,
          }),
        });
        if (!res.ok) return;
        const json = await res.json();
        setSuggestions(json.suggestions ?? []);
        setSuggestion(json.primary ?? null);
        setLatencyMs(typeof json.latencyMs === "number" ? json.latencyMs : null);
      } catch {
        // Ignore aborts
      } finally {
        setLoading(false);
      }
    }, 150);

    return () => {
      clearTimeout(handle);
      abortRef.current?.abort();
    };
  }, [
    form,
    params.description,
    params.vendorId,
    params.vendorName,
    params.gstin,
    params.amount,
    params.enabled,
    queryKey,
    dismissedKey,
  ]);

  const dismiss = useCallback(() => {
    setDismissedKey(queryKey);
    setSuggestion(null);
  }, [queryKey]);

  return { suggestion, suggestions, latencyMs, loading, dismiss };
}

