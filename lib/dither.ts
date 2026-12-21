// Colour ordered dither for the preloader video (app/ui-kit/page.tsx → DitherVideo).
// Each RGB channel is quantised to `levels` steps against an 8×8 Bayer threshold, so colour survives
// and in-between shades become a fine, stable pattern (no frame-to-frame crawl like error diffusion).

// 8×8 Bayer matrix (values 0..63), built by the standard recursive doubling.
export const BAYER: number[] = (() => {
  let m = [[0]];
  for (let k = 0; k < 3; k++) m = [
    ...m.map((r) => [...r.map((v) => 4 * v), ...r.map((v) => 4 * v + 2)]),
    ...m.map((r) => [...r.map((v) => 4 * v + 3), ...r.map((v) => 4 * v + 1)]),
  ];
  return m.flat();
})();

/**
 * Recolours reds and pinks to sky blue in place: hue moves to ~200° (keeping its small offset from red,
 * halved), brightness and chroma stay. Fades out by ±28° from red, so oranges, creams and greys are untouched.
 */
export function redToSky(px: Uint8ClampedArray) {
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2], max = Math.max(r, g, b), min = Math.min(r, g, b), c = max - min;
    if (c < 8 || max !== r) continue; // grey, or not a red-led colour
    const h = ((g - b) / c) * 60; // hue in degrees, -60..60 around red
    const w = Math.min(1, Math.max(0, (28 - Math.abs(h)) / 16)); // full within ±12°
    if (w <= 0) continue;
    // HSV → RGB for hue 186..214° (the cyan–blue sector): red is the minimum, blue the maximum
    const sg = max - (c * (200 + h / 2 - 180)) / 60;
    px[i] = r + (min - r) * w; px[i + 1] = g + (sg - g) * w; px[i + 2] = b + (max - b) * w;
  }
  return px;
}

/** Dithers RGBA pixels (row-major, `w` px wide) in place; alpha is left alone. */
export function ditherRGBA(px: Uint8ClampedArray, w: number, levels = 4) {
  const L = levels - 1;
  for (let i = 0; i < px.length; i += 4) {
    const p = i >> 2, b = (BAYER[(Math.floor(p / w) % 8) * 8 + ((p % w) % 8)] + 0.5) / 64;
    for (let c = 0; c < 3; c++) px[i + c] = (Math.min(L, Math.floor((px[i + c] / 255) * L + b)) * 255) / L;
  }
  return px;
}
