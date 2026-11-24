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

const PX_COLS = 30;
const PX_ROWS = 20; // 360×420 portrait box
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

const PX_GRID = "absolute inset-0 grid gap-px grid-cols-[repeat(30,minmax(0,1fr))] grid-rows-[repeat(20,minmax(0,1fr))]";

export interface PreloaderProps {
  onComplete?: () => void;
  showReplay?: boolean;
  steps?: string[];
  className?: string;
  speedMs?: number;
}

export function Preloader({
  onComplete,
  showReplay = false,
  steps = DEFAULT_BOOT_STEPS,
  className,
  speedMs = 35,
}: PreloaderProps) {
  const [p, setP] = useState(0);
  const reduce = useReducedMotion();
  const shown = reduce ? 100 : p;

  useEffect(() => {
    if (reduce) {
      if (onComplete) onComplete();
      return;
    }
    if (p >= 100) {
      if (onComplete) onComplete();
      return;
    }
    const t = setTimeout(() => setP((v) => Math.min(100, v + 1)), speedMs);
    return () => clearTimeout(t);
  }, [p, reduce, onComplete, speedMs]);

  const stepIndex = Math.min(
    steps.length - 1,
    Math.floor((shown / 100) * (steps.length - 1))
  );
  const step = steps[stepIndex] || "Ready";

  return (
    <div className={cn("space-y-3 font-mono", className)}>
      {showReplay && (
        <Button variant="outline" size="sm" onClick={() => setP(0)} className="font-mono text-xs">
          <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Replay
        </Button>
      )}
      <div className="mx-auto w-full max-w-[360px] border border-[#272727] bg-[#0A0A0A] shadow-2xl">
        <div className="relative h-[340px] sm:h-[380px] overflow-hidden border-b border-[#272727]" aria-hidden>
          {/* Pixels reveal left → right, flash white, then settle */}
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

        <div className="space-y-5 p-5">
          <div className="flex items-end justify-between gap-4">
            <div className="flex items-center">
              <Image
                src="/logo-white.png"
                alt="Aupulens"
                width={100}
                height={26}
                className="h-[24px] w-auto"
                unoptimized
              />
            </div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-[#757575]">ERP · 2026.11</p>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between gap-4 font-mono text-[11px]">
              <span className="truncate text-[#757575]" aria-live="polite">
                {step}
              </span>
              <span className="tabular-nums text-[#F2F2F2] font-medium">{shown}%</span>
            </div>
            <div
              role="progressbar"
              aria-label="Starting Aupulens"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={shown}
              className="h-px bg-[#272727]"
            >
              <div className="h-px bg-[#F2F2F2] transition-all duration-75" style={{ width: `${shown}%` }} />
            </div>
          </div>

          <p className="font-mono text-[10px] text-[#525252]">
            © 2026 Aupulens. Powering the planning systems.
          </p>
        </div>
      </div>
    </div>
  );
}

