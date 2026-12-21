// Procedural preloader scenes. Each draws one frame into a small canvas (one canvas px = one dither cell);
// DitherScene then Bayer-dithers it (lib/dither). Everything is relative to w/h, so any size works, and every
// motion is periodic, so the loops never jump. Painted soft on purpose: the dither supplies the texture.

type Ctx = CanvasRenderingContext2D;
export type Scene = {
  label: string;
  /** Draws the frame at `t` seconds. */
  draw: (c: Ctx, w: number, h: number, t: number) => void;
  /** Moment shown as a still frame when motion is reduced. */
  still: number;
};

const TAU = Math.PI * 2;
const fract = (x: number) => x - Math.floor(x);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => { x = clamp01(x); return x * x * (3 - 2 * x); };
const rgba = ([r, g, b]: number[], a: number) => `rgba(${r},${g},${b},${a})`;

function sky(c: Ctx, w: number, y0: number, y1: number, stops: [number, string][]) {
  const g = c.createLinearGradient(0, y0, 0, y1);
  for (const [o, col] of stops) g.addColorStop(o, col);
  c.fillStyle = g;
  c.fillRect(0, y0, w, y1 - y0);
}
function disc(c: Ctx, x: number, y: number, r: number, col: string) {
  c.fillStyle = col;
  c.beginPath(); c.arc(x, y, Math.max(0.5, r), 0, TAU); c.fill();
}
function glow(c: Ctx, x: number, y: number, r: number, rgb: number[], a: number) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(rgb, a)); g.addColorStop(1, rgba(rgb, 0));
  c.fillStyle = g;
  c.fillRect(x - r, y - r, 2 * r, 2 * r);
}
/** Filled ridge line of whole-number sine waves; `shift` in px scrolls it and wraps seamlessly every w px. Returns its height at x. */
function ridge(c: Ctx, w: number, h: number, base: number, amp: number, waves: [freq: number, phase: number][], col: string, shift = 0) {
  const y = (x: number) => base + waves.reduce((s, [f, p]) => s + Math.sin(((x + shift) / w) * f * TAU + p), 0) * (amp / waves.length);
  c.fillStyle = col;
  c.beginPath(); c.moveTo(0, h);
  for (let x = 0; x <= w; x++) c.lineTo(x, y(x));
  c.lineTo(w, h); c.closePath(); c.fill();
  return y;
}
/** Flat-bottomed cumulus: shaded underside, lit top. */
function cloud(c: Ctx, x: number, y: number, s: number, lit: string, shade: string) {
  const puffs: [number, number, number][] = [[0, 0, 1], [0.95, -0.3, 0.8], [1.75, 0.1, 0.62], [-0.9, 0.12, 0.7]];
  c.save();
  c.beginPath(); c.rect(x - 2 * s, y - 2 * s, 5 * s, 2.3 * s); c.clip();
  for (const [dx, dy, r] of puffs) disc(c, x + dx * s, y + dy * s + 0.16 * s, r * s, shade);
  for (const [dx, dy, r] of puffs) disc(c, x + dx * s - 0.08 * s, y + dy * s - 0.06 * s, r * s * 0.9, lit);
  c.restore();
}
function tree(c: Ctx, x: number, y: number, s: number, dark: string, lit: string) {
  c.fillStyle = "#4a3a2c"; c.fillRect(x - s * 0.12, y - s * 0.9, s * 0.24, s * 0.9);
  disc(c, x, y - s * 1.25, s * 0.62, dark);
  disc(c, x - s * 0.18, y - s * 1.42, s * 0.36, lit);
}

// ── Hills & clouds ─────────────────────────────────────────────────────────────────
const hills: Scene = {
  label: "Hills",
  still: 24,
  draw(c, w, h, t) {
    sky(c, w, 0, h * 0.74, [[0, "#5d93c8"], [0.55, "#a9cee6"], [1, "#f3e3b8"]]);
    glow(c, w * 0.72, h * 0.3, w * 0.42, [255, 238, 180], 0.55);
    disc(c, w * 0.72, h * 0.3, w * 0.065, "#fff4cf");
    for (let i = 0; i < 4; i++) {
      const span = w * 1.7, x = fract(i * 0.29 + t / (110 - i * 14)) * span - w * 0.35;
      cloud(c, x, h * (0.12 + 0.075 * i), w * (0.06 + 0.012 * (i % 2)), "#ffffff", "#c9d8e8");
    }
    ridge(c, w, h, h * 0.6, h * 0.05, [[2, 0.3], [5, 1.2]], "#86a7bd", t * 0.6);
    const mid = ridge(c, w, h, h * 0.69, h * 0.07, [[1, 2], [3, 0.4], [7, 1]], "#7fb36b", t * 1.6);
    // farmhouse riding the mid ridge
    const hx = fract(0.62 - (t * 1.6) / w) * w, hy = mid(hx);
    c.fillStyle = "#efe6d6"; c.fillRect(hx - w * 0.035, hy - h * 0.035, w * 0.07, h * 0.035);
    c.fillStyle = "#b5544a"; c.beginPath(); c.moveTo(hx - w * 0.045, hy - h * 0.034); c.lineTo(hx, hy - h * 0.065); c.lineTo(hx + w * 0.045, hy - h * 0.034); c.fill();
    const near = ridge(c, w, h, h * 0.8, h * 0.06, [[2, 2.4], [4, 0.2]], "#5a9449", t * 4);
    for (const u of [0.12, 0.38, 0.47, 0.81]) {
      const x = fract(u - (t * 4) / w) * w;
      tree(c, x, near(x) + 2, h * 0.05, "#3f7535", "#5f9a4c");
    }
    ridge(c, w, h, h * 0.93, h * 0.035, [[3, 1], [8, 0.5]], "#3f7337", t * 9);
  },
};

// ── Dock yard ──────────────────────────────────────────────────────────────────────
const DOCK_LOOP = 26;
const dock: Scene = {
  label: "Dock yard",
  still: 12,
  draw(c, w, h, t) {
    const u = fract(t / DOCK_LOOP);
    const k = u < 0.35 ? smooth(u / 0.35) : u < 0.8 ? 1 : 1 - smooth((u - 0.8) / 0.2); // truck: in, hold, out
    const open = u < 0.35 ? 0 : u < 0.45 ? smooth((u - 0.35) / 0.1) : u < 0.7 ? 1 : u < 0.8 ? 1 - smooth((u - 0.7) / 0.1) : 0;
    sky(c, w, 0, h * 0.2, [[0, "#8fb4da"], [1, "#f1cfa8"]]);
    for (let i = 0; i < 2; i++) cloud(c, fract(i * 0.5 + t / 140) * w * 1.6 - w * 0.3, h * (0.06 + i * 0.05), w * 0.05, "#fff7ea", "#e3c9b4");
    // facade
    const roof = h * 0.16, plat = h * 0.62;
    c.fillStyle = "#7d838b"; c.fillRect(0, roof - h * 0.02, w, h * 0.02);
    c.fillStyle = "#d9d3c6"; c.fillRect(0, roof, w, plat - roof);
    c.fillStyle = "#cbc4b6"; for (let y = roof + 4; y < plat; y += 4) c.fillRect(0, y, w, 1);
    c.fillStyle = "#3f6ea3"; c.fillRect(w * 0.06, roof + h * 0.04, w * 0.3, h * 0.035);
    const doors = [0.2, 0.5, 0.8], dw = w * 0.21, dh = h * 0.2;
    doors.forEach((cx, i) => {
      const x = cx * w - dw / 2, y = plat - dh, o = i === 1 ? open : 0;
      c.fillStyle = "#2b2622"; c.fillRect(x, y, dw, dh);
      glow(c, cx * w, plat - dh * 0.3, dw * 0.7 * o + 0.5, [242, 200, 121], 0.8 * o);
      c.fillStyle = "#9aa4ae"; c.fillRect(x, y, dw, dh * (1 - o));
      c.fillStyle = "#8a939d"; for (let yy = y + 3; yy < y + dh * (1 - o); yy += 3) c.fillRect(x, yy, dw, 1);
      c.fillStyle = "#6d6a64"; c.fillRect(x - 2, y - 2, dw + 4, 2); c.fillRect(x - 2, y, 2, dh); c.fillRect(x + dw, y, 2, dh);
      const lamp = i === 1 ? (k > 0.98 ? "#7bd35f" : "#f0695e") : i === 0 ? "#f0695e" : "#7bd35f";
      disc(c, cx * w, y - h * 0.025, w * 0.012, lamp);
    });
    // dock platform and bumpers
    c.fillStyle = "#8e9196"; c.fillRect(0, plat, w, h * 0.04);
    c.fillStyle = "#2a2a2c"; doors.forEach((cx) => { c.fillRect(cx * w - dw / 2 - 2, plat, 3, h * 0.035); c.fillRect(cx * w + dw / 2 - 1, plat, 3, h * 0.035); });
    // yard: asphalt with guide lines converging on door 2
    sky(c, w, plat + h * 0.04, h, [[0, "#55585d"], [1, "#3e4045"]]);
    c.strokeStyle = "#e7d27a"; c.lineWidth = 1;
    for (const s of [-1, 1]) { c.beginPath(); c.moveTo(w * 0.5 + s * dw * 0.48, plat + h * 0.04); c.lineTo(w * 0.5 + s * w * 0.55, h); c.stroke(); }
    // lamp posts
    for (const x of [w * 0.04, w * 0.96]) {
      c.fillStyle = "#3c3f44"; c.fillRect(x - 1, h * 0.36, 2, h * 0.5);
      glow(c, x, h * 0.36, w * 0.12, [255, 226, 160], 0.55);
      disc(c, x, h * 0.36, 2, "#fff1c8");
    }
    // truck rear, backing in: bigger and lower while it is still close to us
    const s = 1.9 - 0.9 * k, by = plat + h * 0.05 + (1 - k) * h; // k = 0 parks it fully below the frame
    const tw = w * 0.2 * s, th = h * 0.21 * s, x0 = w * 0.5 - tw / 2;
    c.fillStyle = "rgba(0,0,0,0.35)"; c.beginPath(); c.ellipse(w * 0.5, by, tw * 0.6, th * 0.08, 0, 0, TAU); c.fill();
    c.fillStyle = "#1e1f22"; c.fillRect(x0 + tw * 0.05, by - th * 0.16, tw * 0.22, th * 0.16); c.fillRect(x0 + tw * 0.73, by - th * 0.16, tw * 0.22, th * 0.16);
    c.fillStyle = "#3a3c40"; c.fillRect(x0 + tw * 0.02, by - th * 0.2, tw * 0.96, th * 0.05);
    c.fillStyle = "#eeede8"; c.fillRect(x0, by - th * 1.15, tw, th * 0.95);
    c.fillStyle = "#d3d2cc"; c.fillRect(x0 + tw / 2 - 0.5, by - th * 1.15, 1, th * 0.95); c.fillRect(x0, by - th * 0.26, tw, th * 0.04);
    c.fillStyle = "#c0574f"; for (let i = 0; i < 6; i += 2) c.fillRect(x0 + (tw * i) / 6, by - th * 0.3, tw / 6, th * 0.03);
    const reversing = k > 0.01 && k < 0.99;
    disc(c, x0 + tw * 0.08, by - th * 0.33, tw * 0.035, reversing ? "#ffe9c4" : "#ff6b5e");
    disc(c, x0 + tw * 0.92, by - th * 0.33, tw * 0.035, reversing ? "#ffe9c4" : "#ff6b5e");
  },
};

// ── Harbour at dusk ────────────────────────────────────────────────────────────────
const CONTAINERS = ["#c0574f", "#3f6ea3", "#d6b638", "#5f8f47", "#e6e3dc", "#3f6ea3", "#c0574f", "#d6b638"];
const harbour: Scene = {
  label: "Harbour",
  still: 5, // ship in open water, clear of the cranes
  draw(c, w, h, t) {
    const hz = h * 0.6;
    sky(c, w, 0, hz, [[0, "#2c2d5c"], [0.45, "#76497a"], [0.78, "#df805a"], [1, "#f4b46d"]]);
    for (let i = 0; i < 14; i++) {
      const a = 0.4 + 0.6 * Math.abs(Math.sin(t * 0.5 + i * 1.7));
      c.fillStyle = rgba([255, 255, 255], a * 0.8);
      c.fillRect(fract(i * 0.6180339) * w, fract(i * 0.4142) * h * 0.25, 1, 1);
    }
    glow(c, w * 0.34, hz, w * 0.5, [255, 190, 120], 0.5);
    disc(c, w * 0.34, hz, w * 0.085, "#ffd391");
    ridge(c, w, h, hz - h * 0.012, h * 0.012, [[6, 0], [13, 1]], "#4a3355");
    sky(c, w, hz, h, [[0, "#6b4466"], [1, "#1f2142"]]);
    // sun path on the water: broken strips that narrow toward us and shimmer
    for (let y = hz + 1; y < h; y += 2) {
      const d = (y - hz) / (h - hz), half = w * (0.09 - 0.05 * d) + 3 * Math.sin(t * 1.3 + y * 0.9);
      c.fillStyle = rgba([255, 205, 140], 0.85 - d * 0.6);
      c.fillRect(w * 0.34 - half + 2 * Math.sin(t * 0.8 + y), y, 2 * half * (0.55 + 0.45 * Math.sin(y * 1.7 + t)), 1);
    }
    for (let i = 0; i < 24; i++) {
      const y = hz + 2 + fract(i * 0.37) * (h - hz - 4), x = fract(i * 0.713 + t / (30 + i)) * w;
      c.fillStyle = "rgba(180,140,190,0.45)"; c.fillRect(x, y, 3 + (i % 4), 1);
    }
    // container ship drifting across
    const L = w * 0.56, sx = fract(t / 60 + 0.35) * (w + L * 1.2) - L * 1.1, sy = hz + h * 0.035 + Math.sin(t * 0.7) * 0.6;
    c.fillStyle = "#1c1a2c";
    c.beginPath(); c.moveTo(sx, sy - h * 0.045); c.lineTo(sx + L, sy - h * 0.045); c.lineTo(sx + L * 0.95, sy); c.lineTo(sx + L * 0.04, sy); c.closePath(); c.fill();
    c.fillStyle = "#7c3434"; c.fillRect(sx + L * 0.04, sy - h * 0.008, L * 0.91, h * 0.008);
    const cw = L * 0.085, ch = h * 0.022;
    CONTAINERS.forEach((col, i) => {
      const row = i % 2, x = sx + L * 0.2 + Math.floor(i / 2) * (cw + 1) * 1.6;
      c.fillStyle = col; c.fillRect(x, sy - h * 0.045 - ch * (row + 1), cw * 1.5, ch - 1);
    });
    c.fillStyle = "#e6dfd2"; c.fillRect(sx + L * 0.05, sy - h * 0.1, L * 0.1, h * 0.055);
    c.fillStyle = "#f2c879"; for (let i = 0; i < 3; i++) c.fillRect(sx + L * 0.065 + i * L * 0.028, sy - h * 0.088, 2, 1);
    // quay and two gantry cranes
    c.fillStyle = "#231d33"; c.fillRect(w * 0.7, hz - h * 0.005, w * 0.3, h * 0.05);
    for (const [cx, k] of [[w * 0.77, 1], [w * 0.92, 0.85]] as const) {
      const top = hz - h * 0.27 * k;
      c.fillRect(cx - w * 0.04, top, 2, hz - top); c.fillRect(cx + w * 0.03, top, 2, hz - top);
      c.fillRect(cx - w * 0.2 * k, top, w * 0.27 * k, 2);
      c.fillRect(cx - w * 0.045, top - h * 0.04, w * 0.08, h * 0.04);
      c.fillRect(cx - w * 0.1 * k, top + 2, 1, h * 0.06);
      disc(c, cx - w * 0.2 * k, top, 1.2, Math.sin(t * 1.5 + k * 3) > 0.2 ? "#ff6b5e" : "#5a2a3a");
    }
    // gulls
    c.strokeStyle = "#2a2340"; c.lineWidth = 1;
    for (let i = 0; i < 3; i++) {
      const gx = fract(i * 0.33 + t / (45 + i * 9)) * w * 1.2 - w * 0.1, gy = h * (0.22 + i * 0.07) + Math.sin(t * 0.6 + i) * 3, f = Math.sin(t * 5 + i * 2) * 1.5;
      c.beginPath(); c.moveTo(gx - 4, gy - f); c.lineTo(gx, gy + 1); c.lineTo(gx + 4, gy - f); c.stroke();
    }
  },
};

// ── Factory at dawn ────────────────────────────────────────────────────────────────
const factory: Scene = {
  label: "Factory",
  still: 6,
  draw(c, w, h, t) {
    const base = h * 0.7;
    sky(c, w, 0, base, [[0, "#7ea7d0"], [0.55, "#f1b9a0"], [0.85, "#f8d9a8"]]);
    const sunY = h * 0.47 + Math.sin(t / 12) * 1.5;
    glow(c, w * 0.3, sunY, w * 0.45, [255, 226, 170], 0.6);
    disc(c, w * 0.3, sunY, w * 0.1, "#ffe6ad");
    cloud(c, fract(0.2 + t / 150) * w * 1.6 - w * 0.3, h * 0.13, w * 0.055, "#fff3e6", "#e7c3b6");
    ridge(c, w, h, h * 0.6, h * 0.03, [[2, 0.5], [5, 2]], "#a7a493");
    // chimneys behind the hall, smoke drifting downwind
    for (const [cx, off] of [[0.63, 0], [0.73, 0.5]] as const) {
      const top = h * 0.24 + off * h * 0.03;
      for (let i = 0; i < 12; i++) {
        const a = fract(t / 10 + i / 12 + off * 0.37);
        const x = cx * w + a * w * 0.38 + Math.sin(a * 6 + i) * 2, y = top - a * h * 0.24;
        disc(c, x, y, w * (0.02 + a * 0.06), rgba([236, 230, 224], (1 - a) * 0.75));
      }
      c.fillStyle = "#7b6c62"; c.fillRect(cx * w - w * 0.025, top, w * 0.05, base - top);
      c.fillStyle = "#c0574f"; c.fillRect(cx * w - w * 0.025, top + h * 0.02, w * 0.05, h * 0.015);
      c.fillStyle = "#e9e4dc"; c.fillRect(cx * w - w * 0.025, top + h * 0.035, w * 0.05, h * 0.012);
    }
    // sawtooth hall with lit north lights
    const x0 = w * 0.12, x1 = w * 0.88, eave = h * 0.5, teeth = 5, tw = (x1 - x0) / teeth;
    c.fillStyle = "#a3958a"; c.fillRect(x0, eave, x1 - x0, base - eave);
    for (let i = 0; i < teeth; i++) {
      const x = x0 + i * tw;
      c.fillStyle = "#8b7d73"; c.beginPath(); c.moveTo(x, eave); c.lineTo(x + tw, eave - h * 0.06); c.lineTo(x + tw, eave); c.fill();
      c.fillStyle = "#f2c879"; c.fillRect(x + tw - 2, eave - h * 0.055, 2, h * 0.055);
    }
    c.fillStyle = "#8f8177"; c.fillRect(x0, eave + h * 0.025, x1 - x0, 2);
    for (let i = 0; i < 9; i++) {
      const lit = Math.sin(i * 2.3) > -0.3;
      c.fillStyle = lit ? "#f5cf82" : "#5b534d";
      c.fillRect(x0 + w * 0.03 + i * (x1 - x0 - w * 0.06) / 9, eave + h * 0.06, w * 0.05, h * 0.035);
    }
    c.fillStyle = "#4b4540"; c.fillRect(w * 0.44, base - h * 0.09, w * 0.12, h * 0.09);
    // field, fence, road, and a delivery van on its loop
    sky(c, w, base, h, [[0, "#78955b"], [1, "#56723f"]]);
    c.fillStyle = "#6a5a4a"; for (let x = 2; x < w; x += 7) c.fillRect(x, base + h * 0.02, 1, h * 0.03);
    c.fillRect(0, base + h * 0.03, w, 1);
    c.fillStyle = "#5b5e63"; c.fillRect(0, h * 0.82, w, h * 0.07);
    c.fillStyle = "#e7d27a"; for (let x = fract(-t / 6) * 12 - 12; x < w; x += 12) c.fillRect(x, h * 0.855, 6, 1);
    const vx = fract(t / 16) * (w * 1.4) - w * 0.2, vy = h * 0.86;
    c.fillStyle = "#f1f0ea"; c.fillRect(vx, vy - h * 0.05, w * 0.13, h * 0.045);
    c.fillStyle = "#3f6ea3"; c.fillRect(vx + w * 0.13, vy - h * 0.038, w * 0.045, h * 0.033);
    c.fillStyle = "#cfe3f2"; c.fillRect(vx + w * 0.152, vy - h * 0.034, w * 0.018, h * 0.012);
    disc(c, vx + w * 0.03, vy - 1, 2, "#1e1f22"); disc(c, vx + w * 0.15, vy - 1, 2, "#1e1f22");
  },
};

export const SCENES = { hills, dock, harbour, factory } satisfies Record<string, Scene>;
export type SceneId = keyof typeof SCENES;
