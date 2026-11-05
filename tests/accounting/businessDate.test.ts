/**
 * Business dates must not depend on where the server runs. Run this file under both TZ=UTC and TZ=Asia/Kolkata: Vercel is
 * UTC, a developer's machine is IST, and the original bug only showed on one of them.
 */
import { describe, it, expect } from "vitest";
import { businessDate, businessDayRange, businessTimestamp, formatBusinessDate } from "@/lib/accounting/reportDate";

describe(`business dates (TZ=${process.env.TZ ?? "default"})`, () => {
  it.each([
    ["midnight IST is the new day", "2026-10-21T18:30:00.000Z", "2026-10-22", "22 Oct 2026"],
    ["one millisecond earlier is the old day", "2026-10-21T18:29:59.999Z", "2026-10-21", "21 Oct 2026"],
    ["a date-only value saved at UTC midnight keeps its day", "2026-10-22T00:00:00.000Z", "2026-10-22", "22 Oct 2026"],
    ["month end rolls over", "2026-10-31T18:30:00.000Z", "2026-11-01", "1 Nov 2026"],
    ["year end rolls over", "2026-12-31T18:30:00.000Z", "2027-01-01", "1 Jan 2027"],
    ["leap day", "2028-02-29T00:00:00.000Z", "2028-02-29", "29 Feb 2028"],
  ])("%s", (_name, stored, day, shown) => {
    expect(businessDate(new Date(stored))).toBe(day);
    expect(businessDate(stored)).toBe(day);
    expect(formatBusinessDate(stored)).toBe(shown);
  });

  it.each([[null], [undefined], [""], ["not a date"], [new Date("nope")]])("%s has no date", (value) => {
    expect(businessDate(value)).toBeNull();
    expect(formatBusinessDate(value)).toBe("—");
    expect(businessTimestamp(value)).toBe("—");
  });

  it("a timestamp keeps its time and names the zone", () => {
    const shown = businessTimestamp("2026-10-22T08:35:00.000Z");
    expect(shown).toMatch(/^22 Oct 2026, 2:05 pm IST$/i);
  });

  describe("range", () => {
    const range = businessDayRange("2026-10-22", "2026-10-22")!;
    const inside = (iso: string) => new Date(iso) >= range.$gte && new Date(iso) <= range.$lte;

    it("covers exactly one IST day, both ends inclusive", () => {
      expect(range.$gte.toISOString()).toBe("2026-10-21T18:30:00.000Z");
      expect(range.$lte.toISOString()).toBe("2026-10-22T18:29:59.999Z");
      expect(inside("2026-10-21T18:30:00.000Z")).toBe(true);
      expect(inside("2026-10-22T18:29:59.999Z")).toBe(true);
      expect(inside("2026-10-21T18:29:59.999Z")).toBe(false);
      expect(inside("2026-10-22T18:30:00.000Z")).toBe(false);
    });

    it("keeps date-only values on their own day and off the neighbours", () => {
      expect(inside("2026-10-22T00:00:00.000Z")).toBe(true);
      expect(inside("2026-10-21T00:00:00.000Z")).toBe(false);
      expect(inside("2026-10-23T00:00:00.000Z")).toBe(false);
    });

    it("crosses month and year ends", () => {
      expect(businessDayRange("2026-10-31", "2026-10-31")!.$lte.toISOString()).toBe("2026-10-31T18:29:59.999Z");
      expect(businessDayRange("2027-01-01", "")!.$gte.toISOString()).toBe("2026-12-31T18:30:00.000Z");
    });

    it("leaves a missing or invalid end open, as the routes did", () => {
      expect(businessDayRange("", "")).toBeUndefined();
      expect(Object.keys(businessDayRange("2026-10-22", "")!)).toEqual(["$gte"]);
      expect(Object.keys(businessDayRange("", "2026-10-22")!)).toEqual(["$lte"]);
      expect(businessDayRange("not a date", "")).toBeUndefined();
    });

    it("reads a full timestamp as its business day", () => {
      expect(businessDayRange("2026-10-21T20:00:00.000Z", "")!.$gte.toISOString()).toBe("2026-10-21T18:30:00.000Z");
    });
  });
});
