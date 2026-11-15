/**
 * Business dates must not depend on where the server runs. Run this file under both TZ=UTC and TZ=Asia/Kolkata: Vercel is
 * UTC, a developer's machine is IST, and the original bug only showed on one of them.
 */
import { describe, it, expect } from "vitest";
import { businessDate, businessDayRange, businessDayStart, businessMonthEndDay, businessMonthKey, businessMonthStart, businessTimestamp, formatBusinessDate, toDateEndInTimeZone } from "@/lib/accounting/reportDate";
import { getPeriodKey } from "@/lib/accounting/reports";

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

// Phase 3 Batch 3.2 (A-07): analytics windows and period keys use the IST business calendar on any server timezone.

describe(`analytics business months and period keys (A-07, TZ=${process.env.TZ ?? "default"})`, () => {
  // 00:30 IST on 1 Nov 2026 is still 31 Oct in UTC: the case a UTC server got wrong.
  const earlyNov = new Date("2026-10-31T19:00:00.000Z");

  it("starts business months at 00:00 IST, also when UTC is still in the previous month", () => {
    expect(businessMonthKey(0, earlyNov)).toBe("2026-11");
    expect(businessMonthStart(0, earlyNov).toISOString()).toBe("2026-10-31T18:30:00.000Z");
    expect(businessMonthStart(1, earlyNov).toISOString()).toBe("2026-09-30T18:30:00.000Z");
    expect(businessMonthStart(-1, earlyNov).toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(businessMonthKey(11, earlyNov)).toBe("2025-12");
    expect(businessMonthStart(11, earlyNov).toISOString()).toBe("2025-11-30T18:30:00.000Z");
  });

  it("ends a business month at 23:59:59.999 IST on its last day, with no overlap into the next month", () => {
    const lastDay = businessMonthEndDay(0, earlyNov);
    expect(lastDay.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    const end = toDateEndInTimeZone(lastDay, "Asia/Kolkata");
    expect(end.toISOString()).toBe("2026-11-30T18:29:59.999Z");
    expect(end.getTime() + 1).toBe(businessMonthStart(-1, earlyNov).getTime());
    expect(businessMonthEndDay(0, new Date("2028-02-10T00:00:00.000Z")).toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  it("crosses year ends and the 31 March / 1 April financial-year boundary", () => {
    const newYear = new Date("2026-12-31T18:45:00.000Z"); // 00:15 IST, 1 Jan 2027
    expect(businessMonthKey(0, newYear)).toBe("2027-01");
    expect(businessMonthKey(1, newYear)).toBe("2026-12");
    const fyStart = new Date("2027-03-31T18:30:00.000Z"); // 00:00 IST, 1 Apr 2027
    expect(businessMonthKey(0, fyStart)).toBe("2027-04");
    expect(businessMonthKey(0, new Date(fyStart.getTime() - 1))).toBe("2027-03");
  });

  it("counts business days back from today's IST date", () => {
    expect(businessDayStart(0, earlyNov).toISOString()).toBe("2026-10-31T18:30:00.000Z");
    expect(businessDayStart(89, earlyNov).toISOString()).toBe("2026-08-03T18:30:00.000Z");
  });

  it.each([
    ["an instant just after midnight IST belongs to the new day and month", "2026-10-31T18:30:00.000Z", "2026-11-01", "2026-11"],
    ["one millisecond earlier stays in the old month", "2026-10-31T18:29:59.999Z", "2026-10-31", "2026-10"],
    ["a date-only value saved at UTC midnight keeps its day (no double conversion)", "2026-11-01T00:00:00.000Z", "2026-11-01", "2026-11"],
    ["a date-only month end keeps its month", "2026-10-31T00:00:00.000Z", "2026-10-31", "2026-10"],
    ["year end rolls into January in IST", "2026-12-31T19:00:00.000Z", "2027-01-01", "2027-01"],
    ["financial-year end: 23:59 IST on 31 March stays in March", "2027-03-31T18:29:00.000Z", "2027-03-31", "2027-03"],
    ["financial-year start: 00:00 IST on 1 April is April", "2027-03-31T18:30:00.000Z", "2027-04-01", "2027-04"],
  ])("period key: %s", (_name, stored, day, month) => {
    expect(getPeriodKey(new Date(stored), "day")).toBe(day);
    expect(getPeriodKey(new Date(stored), "month")).toBe(month);
  });
});
