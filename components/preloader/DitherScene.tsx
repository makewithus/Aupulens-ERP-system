"use client";

import { useEffect, useRef } from "react";
import { useReducedMotion } from "framer-motion";
import { ditherRGBA } from "@/lib/dither";
import { SCENES, type SceneId } from "./scenes";

/**
 * A procedural scene (./scenes) drawn at one canvas px per `cell` CSS px, ordered-dithered per channel to
 * `levels` steps (lib/dither), then scaled up with hard pixels. 30 fps is plenty for these slow loops.
 * With reduced motion it renders the scene's still frame once.
 */
export function DitherScene({ scene, cell = 2, levels = 4, className }: { scene: SceneId; cell?: number; levels?: number; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current, ctx = el?.getContext("2d");
    const small = document.createElement("canvas");
    const sx = small.getContext("2d", { willReadFrequently: true });
    if (!el || !ctx || !sx) return;
    const { draw, still } = SCENES[scene];
    const start = performance.now();
    let id = 0, last = 0;
    const render = (t: number) => {
      const cols = small.width, rows = small.height;
      if (!cols || !rows) return;
      draw(sx, cols, rows, t);
      const img = sx.getImageData(0, 0, cols, rows);
      ditherRGBA(img.data, cols, levels);
      sx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = false;
      const k = cell * (window.devicePixelRatio || 1);
      ctx.drawImage(small, 0, 0, cols * k, rows * k); // exact cells; the last partial row/column crops
    };
    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight, dpr = window.devicePixelRatio || 1;
      if (!w || !h) return;
      small.width = Math.ceil(w / cell); small.height = Math.ceil(h / cell);
      el.width = Math.round(w * dpr); el.height = Math.round(h * dpr);
      render(reduce ? still : (performance.now() - start) / 1000);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    const tick = (now: number) => {
      id = requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      render((now - start) / 1000);
    };
    if (!reduce) id = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(id); ro.disconnect(); };
  }, [scene, cell, levels, reduce]);
  return <canvas ref={ref} className={className ?? "absolute inset-0 h-full w-full bg-[#0A0A0A]"} aria-hidden />;
}
