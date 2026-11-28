import { describe, it, expect } from "vitest";
import {
  getWorkingCapitalBadge,
  getCashRunwayBadge,
  getOperatingMarginBadge,
} from "@/lib/finance/solvencyBadges";

describe("Finance solvency badge state mapping", () => {
  it("handles null, undefined, negative, zero, and positive Working Capital", () => {
    expect(getWorkingCapitalBadge(null)).toMatchObject({ label: "No data" });
    expect(getWorkingCapitalBadge(undefined)).toMatchObject({ label: "No data" });
    expect(getWorkingCapitalBadge(-25000)).toMatchObject({ label: "Deficit" });
    expect(getWorkingCapitalBadge(0)).toMatchObject({ label: "Balanced" });
    expect(getWorkingCapitalBadge(150000)).toMatchObject({ label: "Solvent" });
  });

  it("handles null, watch (<3 months), and healthy Cash Runway", () => {
    expect(getCashRunwayBadge(null)).toMatchObject({ label: "No data" });
    expect(getCashRunwayBadge(undefined)).toMatchObject({ label: "No data" });
    expect(getCashRunwayBadge(0)).toMatchObject({ label: "Watch" });
    expect(getCashRunwayBadge(2.9)).toMatchObject({ label: "Watch" });
    expect(getCashRunwayBadge(3)).toMatchObject({ label: "Run-Rate" });
  });

  it("handles null (unavailable), negative, zero, and positive Operating Margin", () => {
    expect(getOperatingMarginBadge(null)).toMatchObject({ label: "No data" });
    expect(getOperatingMarginBadge(undefined)).toMatchObject({ label: "No data" });
    expect(getOperatingMarginBadge(-4.5)).toMatchObject({ label: "Loss" });
    expect(getOperatingMarginBadge(0)).toMatchObject({ label: "Break-even" });
    expect(getOperatingMarginBadge(14.2)).toMatchObject({ label: "Profitable" });
  });
});

