"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { useReducedMotion } from "framer-motion";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const DEFAULT_BOOT_STEPS = [
  "Initializing workspace…",
  "Reading preferences…",
  "Loading modules: Finance, Sales, CRM…",
  "Syncing ledgers…",
  "Connecting bank feeds…",
  "Ready",
];

const PX_COLS = 60;
const PX_ROWS = 36;
const PX_RAMP = ["#0A0A0A", "#161616", "#272727", "#525252", "#757575", "#6CADF5", "#F2F2F2"];
const SCAN_SPAN = 85;

// Integer hash (murmur3 fmix) to guarantee deterministic server and client hydration
const hash = (n: number) => {
  n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
  n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
  return ((n ^ (n >>> 16)) >>> 0) / 2 ** 32;
};

function scanAt(x: number, jitter: number) {
  return (x / PX_COLS) * SCAN_SPAN + jitter * (100 - SCAN_SPAN);
}

const PIXELS = Array.from({ length: PX_COLS * PX_ROWS }, (_, i) => {
  const x = i % PX_COLS;
  const y = Math.floor(i / PX_COLS);
  const r = hash(i + 1);
  const light = 1 - Math.abs(x / PX_COLS - (y / PX_ROWS) * 0.4 - 0.4) * 2.2 + (r - 0.5) * 0.4;
  const color = r < 0.06 ? "#A77DFF" : PX_RAMP[Math.min(PX_RAMP.length - 1, Math.max(0, Math.round(light * (PX_RAMP.length - 1))))];
  return { color, at: scanAt(x, hash(i + 50_000)) };
});

const PX_GRID = "absolute inset-0 grid gap-px grid-cols-[repeat(60,minmax(0,1fr))] grid-rows-[repeat(36,minmax(0,1fr))]";

export interface PreloaderProps {
  onComplete?: () => void;
  showReplay?: boolean;
  steps?: string[];
  className?: string;
  speedMs?: number;
  fullScreen?: boolean;
  /** Optional real-time completion percentage (0-100) from boot warmup. */
  progress?: number | null;
  /** Optional promise to await before completing to 100%, keeping modules warming behind the loader. */
  waitForReady?: Promise<unknown> | null;
}

const LOGO_RATIO = 890 / 228;

export function Preloader({
  onComplete,
  showReplay = false,
  steps = DEFAULT_BOOT_STEPS,
  className,
  speedMs = 40,
  fullScreen = true,
  progress = null,
  waitForReady = null,
}: PreloaderProps) {
  const [p, setP] = useState(0);
  const [readySettled, setReadySettled] = useState(!waitForReady);
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!waitForReady) {
      setReadySettled(true);
      return;
    }
    let active = true;
    setReadySettled(false);
    Promise.resolve(waitForReady)
      .catch(() => {})
      .finally(() => {
        if (active) setReadySettled(true);
      });
    return () => {
      active = false;
    };
  }, [waitForReady]);

  const shown = reduce ? (readySettled ? 100 : 94) : p;

  useEffect(() => {
    if (shown >= 100 && readySettled) {
      // Brief pause on 100% so "Ready 100%" registers cleanly before entering the warmed workspace
      const endTimer = setTimeout(() => {
        if (onComplete) onComplete();
      }, 120);
      return () => clearTimeout(endTimer);
    }

    const progressCap = readySettled ? 100 : 95;
    if (!readySettled && shown >= progressCap) {
      return;
    }

    const realTarget =
      progress !== null && Number.isFinite(progress)
        ? Math.min(95, Math.max(0, Math.round(progress)))
        : 0;

    // Continuously ease forward without freezing at early milestones (e.g. 15%);
    // accelerate toward real warmup progress whenever network calls complete ahead.
    const tickDelay = readySettled
      ? Math.max(16, Math.round(speedMs * 0.5))
      : shown < realTarget
        ? Math.max(24, Math.round(speedMs * 0.7))
        : shown < 65
          ? speedMs
          : shown < 85
            ? Math.round(speedMs * 2.5)
            : Math.round(speedMs * 5);

    const t = setTimeout(() => {
      setP((prev) => {
        if (prev >= progressCap) return prev;
        const step = readySettled
          ? prev >= 92
            ? 3
            : 2
          : prev < realTarget
            ? Math.min(2, realTarget - prev)
            : 1;
        return Math.min(progressCap, prev + step);
      });
    }, tickDelay);
    return () => clearTimeout(t);
  }, [p, shown, progress, readySettled, onComplete, speedMs]);

  const stepIndex =
    shown >= 100
      ? steps.length - 1
      : Math.min(
          steps.length - 1,
          Math.floor((shown / 100) * (steps.length - 1))
        );
  const step = steps[stepIndex] || "Ready";

  if (fullScreen) {
    return (
      <div
        className={cn(
          "fixed inset-0 z-[999999] w-screen h-screen bg-[#0A0A0A] overflow-hidden select-none font-mono",
          className
        )}
      >
        {/* Full-screen background pixel sweep covering 100vw x 100vh */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden>
          <div
            className={cn(PX_GRID, "scale-110")}
            style={{ filter: "blur(14px)" }}
          >
            {PIXELS.map((px, i) => (
              <div
                key={i}
                className="transition-colors duration-300"
                style={{
                  background:
                    shown <= px.at
                      ? "#0A0A0A"
                      : shown - px.at < 3
                      ? "#F2F2F2"
                      : px.color,
                }}
              />
            ))}
          </div>
          {/* Subtle gradient overlay to guarantee top & bottom typography contrast */}
          <div className="absolute inset-0 bg-gradient-to-t from-[#0A0A0A]/85 via-transparent to-[#0A0A0A]/75 pointer-events-none" />
        </div>

        {/* Foreground Interface */}
        <div className="relative z-10 flex flex-col justify-between w-full h-full p-6 sm:p-10 md:p-14 pointer-events-none">
          {/* Top Brand Bar */}
          <div className="flex items-center justify-between w-full border-b border-[#272727]/80 pb-5">
            <div className="flex items-center gap-3">
              <Image
                src="/logo-white.png"
                alt="Aupulens"
                height={32}
                width={Math.round(32 * LOGO_RATIO)}
                className="h-[28px] sm:h-[32px] w-auto drop-shadow-md"
                unoptimized
                priority
              />
            </div>
            <div className="flex items-center gap-3">
              <span className="inline-block h-2 w-2 rounded-full bg-[#6CADF5] animate-pulse shadow-[0_0_8px_#6CADF5]" />
              <p className="font-mono text-xs sm:text-sm uppercase tracking-wider text-[#A3A3A3] drop-shadow">
                ERP · 2026.11
              </p>
            </div>
          </div>

          {/* Bottom Progress & Status Bar - Full Width */}
          <div className="w-full space-y-4">
            <div className="flex items-end justify-between gap-4 font-mono">
              <div className="space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-[#757575]">Status</p>
                <p className="text-sm sm:text-base text-[#F2F2F2] font-medium tracking-wide drop-shadow">
                  {step}
                </p>
              </div>
              <div className="text-right">
                <p className="text-[11px] uppercase tracking-wider text-[#757575]">Progress</p>
                <p className="tabular-nums text-xl sm:text-2xl text-[#F2F2F2] font-bold drop-shadow">
                  {shown}%
                </p>
              </div>
            </div>

            <div
              role="progressbar"
              aria-label="Starting Aupulens"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={shown}
              className="h-px w-full bg-[#272727] overflow-hidden"
            >
              <div
                className="h-px bg-[#F2F2F2] transition-all duration-75 ease-out shadow-[0_0_8px_rgba(255,255,255,0.7)]"
                style={{ width: `${shown}%` }}
              />
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 pt-1 text-[11px] text-[#757575] font-mono">
              <p>© 2026 Aupulens. Powering the planning systems.</p>
              <p className="uppercase tracking-widest text-[#525252]">WORKSPACE BOOT SEQUENCE</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Compact card fallback
  return (
    <div className={cn("space-y-3 font-mono", className)}>
      {showReplay && (
        <Button variant="outline" size="sm" onClick={() => setP(0)} className="font-mono text-xs">
          <RotateCcw className="mr-1.5 h-4 w-4" /> Replay
        </Button>
      )}
      <div className="mx-auto w-full max-w-[360px] border border-[#272727] bg-[#0A0A0A] shadow-2xl">
        <div className="relative h-[420px] overflow-hidden border-b border-[#272727]" aria-hidden>
          <div className={cn(PX_GRID, "scale-110")} style={{ filter: "blur(6px)" }}>
            {PIXELS.map((px, i) => (
              <div
                key={i}
                className="transition-colors duration-300"
                style={{
                  background: shown <= px.at ? "#0A0A0A" : shown - px.at < 3 ? "#F2F2F2" : px.color,
                }}
              />
            ))}
          </div>
        </div>

        <div className="space-y-6 p-6">
          <div className="flex items-end justify-between gap-4">
            <Image
              src="/logo-white.png"
              alt="Aupulens"
              height={28}
              width={Math.round(28 * LOGO_RATIO)}
              className="h-[28px] w-auto"
              unoptimized
            />
            <p className="font-mono text-[11px] uppercase text-[#757575]">ERP · 2026.11</p>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between gap-4 font-mono text-[12px]">
              <span className="truncate text-[#757575]" aria-live="polite">
                {step}
              </span>
              <span className="tabular-nums text-[#F2F2F2]">{shown}%</span>
            </div>
            <div
              role="progressbar"
              aria-label="Starting Aupulens"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={shown}
              className="h-px bg-[#272727]"
            >
              <div className="h-px bg-[#F2F2F2]" style={{ width: `${shown}%` }} />
            </div>
          </div>

          <p className="font-mono text-[11px] text-[#525252]">
            © 2026 Aupulens. Powering the planning systems.
          </p>
        </div>
      </div>
    </div>
  );
}
