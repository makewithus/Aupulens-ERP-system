"use client";

import { useEffect, useRef } from "react";
import { useReducedMotion } from "framer-motion";
import {
  CELLS, COLS, DOT_MASK, FPS, LOOP_FRAMES, ROWS, STILL_FRAME,
  decodeFrames, decodePalette, dissolveOrder, frameAt, gunzipBase64,
} from "./seasons";

/**
 * The loader footage (tree, swing and lake through winter, summer and autumn) drawn from code: each frame's
 * 133×146 cell colours come from ./seasonsData, are scaled up with hard pixels to cover the box, then
 * multiplied by the measured LED dot mask. 30 fps, loops seamlessly. With reduced motion: one summer frame.
 */
export function SeasonsLoader({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current, ctx = el?.getContext("2d");
    const small = document.createElement("canvas"), sx = small.getContext("2d");
    const mask = document.createElement("canvas"), mx = mask.getContext("2d");
    if (!el || !ctx || !sx || !mx) return;
    small.width = COLS; small.height = ROWS;
    const img = sx.createImageData(COLS, ROWS), scratch = new Uint8Array(CELLS);
    let id = 0, shown = -1, dead = false;
    let frames: Uint8Array | null = null, pal: Uint8Array | null = null, order: Float32Array | null = null;

    // Build the 9px-per-cell LED dot mask once; ResizeObserver only scales it to the viewport.
    const tile = document.createElement("canvas"), tx = tile.getContext("2d");
    const tiled = document.createElement("canvas"), tc = tiled.getContext("2d");
    if (!tx || !tc) return;
    tile.width = tile.height = 9;
    const t = tx.createImageData(9, 9);
    DOT_MASK.forEach((m, i) => { t.data.set([m * 255, m * 255, m * 255, 255], i * 4); });
    tx.putImageData(t, 0, 0);
    tiled.width = COLS * 9; tiled.height = ROWS * 9;
    const pattern = tc.createPattern(tile, "repeat");
    if (pattern) {
      tc.fillStyle = pattern;
      tc.fillRect(0, 0, tiled.width, tiled.height);
    }

    let ox = 0, oy = 0, pitch = 1;
    const draw = (f: number) => {
      if (!frames || !pal || !order || !el.width || !el.height) return;
      const cells = frameAt(frames, order, f, scratch), d = img.data;
      for (let c = 0; c < CELLS; c++) { const k = cells[c] * 3; d[c * 4] = pal[k]; d[c * 4 + 1] = pal[k + 1]; d[c * 4 + 2] = pal[k + 2]; d[c * 4 + 3] = 255; }
      sx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, ox, oy, COLS * pitch, ROWS * pitch);
      ctx.globalCompositeOperation = "multiply";
      ctx.drawImage(mask, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      shown = f;
    };
    const resize = () => {
      const dpr = window.devicePixelRatio || 1, w = Math.round(el.clientWidth * dpr), h = Math.round(el.clientHeight * dpr);
      if (!w || !h) return;
      el.width = mask.width = w; el.height = mask.height = h;
      pitch = Math.max(w / COLS, h / ROWS); // cover, centred
      ox = (w - COLS * pitch) / 2; oy = (h - ROWS * pitch) / 2;
      mx.imageSmoothingEnabled = true;
      mx.drawImage(tiled, ox, oy, COLS * pitch, ROWS * pitch);
      if (shown >= 0) draw(shown);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    const start = performance.now();
    const tick = (now: number) => {
      id = requestAnimationFrame(tick);
      const f = Math.floor(((now - start) / 1000) * FPS) % LOOP_FRAMES;
      if (f !== shown) draw(f);
    };
    // the frame data is ~650 KB, so it loads with the loader rather than with the page bundle
    import("./seasonsData")
      .then(async ({ PALETTE, FRAMES }) => {
        if (dead) return;
        const raw = await gunzipBase64(FRAMES);
        if (dead) return;
        frames = decodeFrames(raw); pal = decodePalette(PALETTE); order = dissolveOrder();
        if (reduce) draw(STILL_FRAME);
        else id = requestAnimationFrame(tick);
      })
      .catch(() => {
        // Keep the dark brand canvas if the lazy chunk fails to load or DecompressionStream is unavailable.
      });
    return () => { dead = true; cancelAnimationFrame(id); ro.disconnect(); };
  }, [reduce]);
  return <canvas ref={ref} className={className ?? "absolute inset-0 h-full w-full bg-[#0A0A0A]"} aria-hidden />;
}
