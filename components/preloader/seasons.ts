// Seasons loader: the loader footage rebuilt as data (./seasonsData) and drawn as an LED dot grid by
// SeasonsLoader. The footage itself ends in autumn and starts in early winter, so after its last frame
// WRAP extra frames dissolve back to frame 0 in soft blobs (the way its own season changes spread).

export const COLS = 133, ROWS = 146, CELLS = COLS * ROWS, FPS = 30;
export const SOURCE_FRAMES = 476;
export const WRAP = 18;
export const LOOP_FRAMES = SOURCE_FRAMES + WRAP;
/** Summer, mid-glitter: shown when motion is reduced. */
export const STILL_FRAME = 285;

/** Average brightness across one dot cell, measured from the footage (9×9 samples, centre = 1). */
export const DOT_MASK = [
  0.45, 0.57, 0.72, 0.83, 0.86, 0.83, 0.72, 0.57, 0.45,
  0.51, 0.66, 0.81, 0.89, 0.91, 0.89, 0.81, 0.67, 0.51,
  0.65, 0.8, 0.92, 0.96, 0.97, 0.96, 0.92, 0.8, 0.65,
  0.77, 0.89, 0.97, 0.99, 1, 1, 0.97, 0.89, 0.77,
  0.82, 0.93, 0.99, 1, 1, 1, 0.99, 0.93, 0.82,
  0.8, 0.92, 0.99, 1, 1, 1, 0.99, 0.92, 0.8,
  0.72, 0.86, 0.96, 1, 1, 1, 0.97, 0.86, 0.72,
  0.6, 0.74, 0.87, 0.94, 0.96, 0.94, 0.87, 0.74, 0.6,
  0.49, 0.6, 0.75, 0.85, 0.89, 0.86, 0.75, 0.6, 0.49,
];

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function gunzipBase64(s: string): Promise<Uint8Array> {
  const stream = new Blob([fromBase64(s)]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export const decodePalette = (s: string) => fromBase64(s); // 256 RGB triples

/** Expands the delta stream (layout in ./seasonsData) into SOURCE_FRAMES full frames of palette indices. */
export function decodeFrames(raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(SOURCE_FRAMES * CELLS);
  out.set(raw.subarray(0, CELLS));
  let p = CELLS;
  const varint = () => {
    let n = 0, shift = 0, b: number;
    do { b = raw[p++]; n += (b & 127) * 2 ** shift; shift += 7; } while (b & 128);
    return n;
  };
  const changed = new Uint32Array(CELLS);
  for (let f = 1; f < SOURCE_FRAMES; f++) {
    const frame = out.subarray(f * CELLS, (f + 1) * CELLS);
    frame.set(out.subarray((f - 1) * CELLS, f * CELLS));
    const count = varint();
    for (let k = 0, cell = -1; k < count; k++) changed[k] = cell += varint() + 1;
    for (let k = 0; k < count; k++) frame[changed[k]] = raw[p++];
  }
  if (p !== raw.length) throw new Error(`seasons: ${raw.length - p} bytes left after decoding`);
  return out;
}

/** Per-cell order for the wrap dissolve, 0..1: blobs about 12 cells wide with a little speckle at the edges. */
export function dissolveOrder(): Float32Array {
  const hash = (x: number, y: number) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
  const ease = (t: number) => t * t * (3 - 2 * t);
  const S = 12, v = new Float32Array(CELLS);
  for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
    const gx = x / S, gy = y / S, ix = Math.floor(gx), iy = Math.floor(gy), fx = ease(gx - ix), fy = ease(gy - iy);
    const top = hash(ix, iy) + (hash(ix + 1, iy) - hash(ix, iy)) * fx;
    const bottom = hash(ix, iy + 1) + (hash(ix + 1, iy + 1) - hash(ix, iy + 1)) * fx;
    v[y * COLS + x] = top + (bottom - top) * fy + 0.25 * hash(x + 0.5, y + 0.5);
  }
  // rank-normalise so each wrap frame turns over the same share of cells
  const order = Array.from(v.keys()).sort((a, b) => v[a] - v[b]), rank = new Float32Array(CELLS);
  order.forEach((cell, i) => { rank[cell] = i / CELLS; });
  return rank;
}

/** Palette indices for loop frame `f` (0..LOOP_FRAMES-1). Wrap frames are written into `scratch`. */
export function frameAt(frames: Uint8Array, order: Float32Array, f: number, scratch: Uint8Array): Uint8Array {
  if (f < SOURCE_FRAMES) return frames.subarray(f * CELLS, (f + 1) * CELLS);
  const p = (f - SOURCE_FRAMES + 1) / (WRAP + 1), last = (SOURCE_FRAMES - 1) * CELLS;
  for (let c = 0; c < CELLS; c++) scratch[c] = order[c] < p ? frames[c] : frames[last + c];
  return scratch;
}
