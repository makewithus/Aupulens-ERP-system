import { describe, expect, it } from "vitest";
import { CELLS, LOOP_FRAMES, SOURCE_FRAMES, decodeFrames, dissolveOrder, frameAt, gunzipBase64 } from "@/components/preloader/seasons";
import { FRAMES, PALETTE } from "@/components/preloader/seasonsData";

const sum = (a: Uint8Array) => a.reduce((s, v) => s + v, 0);

describe("seasons loader data", () => {
  it("decodes every frame to the encoder's own state", async () => {
    const frames = decodeFrames(await gunzipBase64(FRAMES));
    const at = (f: number) => frames.subarray(f * CELLS, (f + 1) * CELLS);
    // index sums the generator printed for these frames
    expect([0, 1, 120, 300, 475].map((f) => sum(at(f)))).toEqual([2157452, 2146988, 1803214, 2580036, 2640079]);
    expect(atob(PALETTE).length).toBe(256 * 3);
  });

  it("dissolves from the last frame back toward frame 0, so the loop has no jump", async () => {
    const frames = decodeFrames(await gunzipBase64(FRAMES)), order = dissolveOrder(), scratch = new Uint8Array(CELLS);
    const first = frames.subarray(0, CELLS), last = frames.subarray((SOURCE_FRAMES - 1) * CELLS);
    const share = (f: number) => { const c = frameAt(frames, order, f, scratch); let n = 0; for (let i = 0; i < CELLS; i++) n += +(c[i] === first[i] && c[i] !== last[i]); return n; };
    const steps = Array.from({ length: LOOP_FRAMES - SOURCE_FRAMES }, (_, k) => share(SOURCE_FRAMES + k));
    expect(steps.every((n, k) => k === 0 || n >= steps[k - 1])).toBe(true);
    expect(steps[0]).toBeGreaterThan(0);
    expect(steps.at(-1)! / CELLS).toBeGreaterThan(0.85);
  });
});
