"use client";

import { useCallback, useEffect, useState } from "react";
import type { ChartSeriesResponse, SeriesQuery } from "./contract";

export type MetricQuery = Pick<SeriesQuery, "metric" | "from" | "to"> & Partial<Pick<SeriesQuery, "grain" | "compare">>;

/** CH-05: one batch request per screen (§63.5 Performance); results in query order. */
export function useMetrics(queries: MetricQuery[]) {
  const key = JSON.stringify(queries);
  const [data, setData] = useState<ChartSeriesResponse[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/analytics/v1/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ series: JSON.parse(key) }),
      });
      if (!res.ok) throw new Error(res.status === 403 ? "You do not have access to these figures." : "Couldn't load these figures. Try again.");
      setData((await res.json()).series);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load these figures. Try again.");
    } finally {
      setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, loading, error, reload: load };
}
