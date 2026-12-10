/** INT-08 key 3 (§64.7): the exact-subset search is deterministic and refuses ambiguity. Pure. */
import { describe, expect, it } from "vitest";
import { exactSubset } from "@/lib/connect/matching";
import { businessDaysBetween } from "@/lib/connect/recon";

const d = (...xs: number[]) => xs.map((dueMinor, i) => ({ id: i, dueMinor }));
const ids = (r: ReturnType<typeof exactSubset<{ id: number; dueMinor: number }>>) => (Array.isArray(r) ? r.map((x) => x.id) : r);

describe("exactSubset (key 3)", () => {
  it("one invoice of exactly the amount wins over combinations", () => expect(ids(exactSubset(d(4_000_000, 7_800_000, 11_800_000), 11_800_000))).toEqual([2]));
  it("finds the only pair (AC-INT-08a: 40,000 + 78,000)", () => expect(ids(exactSubset(d(4_000_000, 9_000_000, 7_800_000), 11_800_000))).toEqual([0, 2]));
  it("finds the only triple", () => expect(ids(exactSubset(d(100, 200, 400, 5_000), 700))).toEqual([0, 1, 2]));
  it("two singles of the amount are ambiguous", () => expect(exactSubset(d(500, 500), 500)).toBe("many"));
  it("two different pairs are ambiguous", () => expect(exactSubset(d(100, 400, 200, 300), 500)).toBe("many"));
  it("never uses more than 3 invoices", () => expect(exactSubset(d(100, 100, 100, 100), 400)).toBe("none"));
  it("no combination", () => expect(exactSubset(d(100, 250), 300)).toBe("none"));
});

describe("businessDaysBetween (bank arrival ageing, IST weekdays)", () => {
  it("Friday to the next Wednesday is 3 business days", () => {
    expect(businessDaysBetween(new Date("2026-12-04T06:00:00Z"), new Date("2026-12-09T07:00:00Z"))).toBe(3);
  });
});
