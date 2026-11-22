"use client";

import { useEffect, useRef, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { useThemeStore } from "@/store/themeStore";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { CategoricalSeriesConfig } from "@/components/charts/CanonicalCategoricalChart";

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[360px] w-full rounded-none" /> },
);

const EMPTY_CHURN_COHORTS = [
  { name: "Low Risk", value: 0, color: "#8AE06C" },
  { name: "Medium Risk", value: 0, color: "#F1DF38" },
  { name: "High Risk", value: 0, color: "#6CADF5" },
  { name: "Critical Risk", value: 0, color: "#F56868" },
];

export function ChurnRiskChart() {
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loading, setLoading] = useState(true);
  const [cohorts, setCohorts] = useState<{ name: string; value: number; color: string }[]>(EMPTY_CHURN_COHORTS);
  const [centerVal, setCenterVal] = useState("0");
  const [defaultCenterVal, setDefaultCenterVal] = useState("0");
  const [hoveredIdx, setHoveredIdx] = useState(-1);

  useEffect(() => {
    fetch("/api/crm/churn")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          const s = d.data;
          const built = [
            { name: "Low Risk", value: s.low || 0, color: "#8AE06C" },
            { name: "Medium Risk", value: s.medium || 0, color: "#F1DF38" },
            { name: "High Risk", value: s.high || 0, color: "#6CADF5" },
            { name: "Critical Risk", value: s.critical || 0, color: "#F56868" },
          ];
          const totalAccounts = built.reduce((sum, c) => sum + c.value, 0);
          setCohorts(built);
          setCenterVal(String(totalAccounts));
          setDefaultCenterVal(String(totalAccounts));
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const total = cohorts.reduce((s, c) => s + c.value, 0);

  const chartData = useMemo(() => {
    return cohorts.map((c) => ({
      name: c.name,
      accounts: c.value,
    }));
  }, [cohorts]);

  const series: CategoricalSeriesConfig[] = useMemo(() => [
    { key: "accounts", name: "Accounts", color: "#8AE06C", unit: " accounts" },
  ], []);

  // Maintain refs for drawing to bypass state closure issues in animation frames
  const drawRef = useRef<(hIdx: number, progress: number) => void>(() => {});
  const hoveredIdxRef = useRef(-1);
  hoveredIdxRef.current = hoveredIdx;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || total === 0) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const size = 260;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    canvas.style.width = size + "px";
    canvas.style.height = size + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cx = size / 2,
      cy = size / 2;
    const outerR = 105,
      innerR = 65;

    let animProgress = 0;
    let animFrame: number;

    const hexToRgba = (hex: string, a: number) => {
      const h = hex.replace("#", "");
      const full = h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
      const r = parseInt(full.substring(0, 2), 16);
      const g = parseInt(full.substring(2, 4), 16);
      const b = parseInt(full.substring(4, 6), 16);
      return `rgba(${r},${g},${b},${a})`;
    };

    function drawDonut(hIdx: number, progress: number) {
      if (!ctx) return;
      ctx.clearRect(0, 0, size, size);
      let startAngle = -Math.PI / 2;
      const ap = Math.min(progress, 1);

      cohorts.forEach((c, i) => {
        const sliceAngle = (c.value / total) * Math.PI * 2 * ap;
        const endAngle = startAngle + sliceAngle;
        const isHovered = hIdx === i;
        const r = isHovered ? outerR + 4 : outerR;

        ctx.beginPath();
        ctx.arc(cx, cy, r, startAngle, endAngle);
        ctx.arc(cx, cy, innerR, endAngle, startAngle, true);
        ctx.closePath();

        ctx.fillStyle = isHovered ? c.color : hexToRgba(c.color, 0.85);
        ctx.fill();

        ctx.strokeStyle = isDark ? "#0a0a0a" : "#ffffff";
        ctx.lineWidth = 2;
        ctx.stroke();

        startAngle = endAngle;
      });
    }

    drawRef.current = drawDonut;

    function animateIn() {
      animProgress += 0.04;
      drawDonut(hoveredIdxRef.current, animProgress);
      if (animProgress < 1) {
        animFrame = requestAnimationFrame(animateIn);
      }
    }

    const handleMouseMove = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const mx = (e.clientX - rect.left) * (size / rect.width);
      const my = (e.clientY - rect.top) * (size / rect.height);
      const dx = mx - cx,
        dy = my - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist < innerR || dist > outerR + 10) {
        if (hoveredIdxRef.current !== -1) {
          setHoveredIdx(-1);
          setCenterVal(defaultCenterVal);
          drawDonut(-1, 1);
        }
        return;
      }

      let angle = Math.atan2(dy, dx);
      if (angle < -Math.PI / 2) angle += Math.PI * 2;
      let cumAngle = -Math.PI / 2;
      let found = -1;
      for (let i = 0; i < cohorts.length; i++) {
        const sa = (cohorts[i].value / total) * Math.PI * 2;
        if (angle >= cumAngle && angle < cumAngle + sa) {
          found = i;
          break;
        }
        cumAngle += sa;
      }

      if (found !== hoveredIdxRef.current) {
        setHoveredIdx(found);
        if (found >= 0) {
          setCenterVal(cohorts[found].value.toString());
        } else {
          setCenterVal(defaultCenterVal);
        }
        drawDonut(found, 1);
      }
    };

    const handleMouseLeave = () => {
      setHoveredIdx(-1);
      setCenterVal(defaultCenterVal);
      drawDonut(-1, 1);
    };

    canvas.addEventListener("mousemove", handleMouseMove);
    canvas.addEventListener("mouseleave", handleMouseLeave);

    animateIn();

    return () => {
      cancelAnimationFrame(animFrame);
      canvas.removeEventListener("mousemove", handleMouseMove);
      canvas.removeEventListener("mouseleave", handleMouseLeave);
    };
  }, [isDark, cohorts, defaultCenterVal, total]);

  return (
    <div className="border border-border bg-card rounded-none p-6 font-mono w-full relative flex flex-col text-foreground space-y-6">
      <div className="flex justify-between items-center gap-4 border-b border-border pb-3">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
            Churn Risk Segments
          </h3>
          <p className="text-[11px] text-muted-foreground mt-0.5">Account health risk cohorts breakdown</p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center min-h-[360px] gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-(--positive)" />
          Loading churn telemetry…
        </div>
      ) : total === 0 ? (
        <div className="flex items-center justify-center min-h-[360px] text-sm text-muted-foreground">
          No accounts scored for churn risk yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
          {/* Main Canonical Categorical Explorer Chart */}
          <div className="xl:col-span-8">
            <CanonicalCategoricalChart
              defaultType="area"
              data={chartData}
              xAxisKey="name"
              series={series}
              metricLabel="Accounts at Risk"
              unit=" accounts"
              height={360}
              loading={loading}
            />
          </div>

          {/* Side Companion Donut Breakdown */}
          <div className="xl:col-span-4 border border-border bg-muted/20 p-4 flex flex-col items-center justify-center">
            <div className="relative w-[260px] h-[260px] flex-shrink-0 mx-auto">
              <canvas ref={canvasRef} className="block"></canvas>
              <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-center pointer-events-none font-mono">
                <div className="text-2xl font-medium tracking-tight text-foreground font-sans tabular-nums">
                  {centerVal}
                </div>
                <div className="text-[9px] text-muted-foreground uppercase tracking-widest mt-0.5">
                  Active Accounts
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-1.5 text-xs text-muted-foreground w-full mt-4">
              {cohorts.map((c, i) => {
                const isHovered = hoveredIdx === i;
                return (
                  <div
                    key={c.name}
                    className={cn(
                      "flex items-center justify-between py-1 px-2 transition-colors cursor-pointer rounded-none border border-border",
                      isHovered ? "bg-muted text-foreground" : "bg-card text-foreground hover:bg-muted"
                    )}
                    onMouseEnter={() => {
                      setHoveredIdx(i);
                      setCenterVal(c.value.toString());
                      drawRef.current(i, 1);
                    }}
                    onMouseLeave={() => {
                      setHoveredIdx(-1);
                      setCenterVal(defaultCenterVal);
                      drawRef.current(-1, 1);
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2 h-2 rounded-none inline-block flex-shrink-0"
                        style={{ backgroundColor: c.color }}
                      ></span>
                      <span className="text-foreground text-[11px]">{c.name}</span>
                    </div>
                    <span className="text-muted-foreground font-mono text-[11px]">{c.value} accts</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
