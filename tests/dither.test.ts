import { describe, expect, it } from "vitest";
import { BAYER, ditherRGBA, redToSky } from "@/lib/dither";

describe("redToSky", () => {
  const px = (r: number, g: number, b: number) => [...redToSky(Uint8ClampedArray.of(r, g, b, 255))];
  it("turns red and pink into sky blue with the same brightness", () => {
    expect(px(255, 0, 0)).toEqual([0, 170, 255, 255]);
    const [r, g, b] = px(244, 100, 106);
    expect(b).toBe(244);
    expect(b > g && g > r).toBe(true);
  });
  it("leaves orange, cream, grey and blue alone", () => {
    for (const c of [[255, 128, 0], [251, 245, 234], [128, 128, 128], [40, 90, 200]]) expect(px(c[0], c[1], c[2])).toEqual([...c, 255]);
  });
});

const flat = (r: number, g: number, b: number, n = 64) => Uint8ClampedArray.from({ length: n * 4 }, (_, i) => [r, g, b, 255][i % 4]);

describe("ditherRGBA", () => {
  it("uses every Bayer threshold exactly once", () => {
    expect([...BAYER].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => i));
  });
  it("keeps colours that already sit on a level, and alpha", () => {
    expect([...ditherRGBA(flat(0, 85, 255), 8)]).toEqual([...flat(0, 85, 255)]);
  });
  it("only outputs quantised levels, averaging back to the input colour", () => {
    const out = ditherRGBA(flat(40, 128, 200), 8); // one 8×8 tile covers every threshold
    for (let c = 0; c < 3; c++) {
      const ch = out.filter((_, i) => i % 4 === c);
      ch.forEach((v) => expect([0, 85, 170, 255]).toContain(v));
      expect(ch.reduce((s, v) => s + v, 0) / ch.length).toBeCloseTo([40, 128, 200][c], -1);
    }
  });
});
