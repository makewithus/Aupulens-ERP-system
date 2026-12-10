import { describe, expect, it } from "vitest";
import { formatMinor, minorToMajor, MoneyParseError, parseMoney, type FormatMinorOptions } from "@/lib/parse/money";
import { DateParseError, parseDate } from "@/lib/parse/date";

describe("MIG-02 money parsing", () => {
  it("AC-MIG-02a: Indian grouping, Dr/Cr, brackets and symbols", () => {
    expect(parseMoney("1,18,000.00 Dr")).toEqual({ minor: BigInt("11800000"), drCr: "Dr" });
    expect(parseMoney("(500.00)")).toEqual({ minor: -BigInt("50000"), drCr: null });
    expect(parseMoney("₹1,000")).toEqual({ minor: BigInt("100000"), drCr: null });
    expect(parseMoney("500 Cr")).toEqual({ minor: -BigInt("50000"), drCr: "Cr" });
    expect(parseMoney("Rs. 2,50,000.5")?.minor).toBe(BigInt("25000050"));
    expect(parseMoney("INR 118,000.00")?.minor).toBe(BigInt("11800000"));
    expect(parseMoney("-₹10")?.minor).toBe(-BigInt("1000"));
    expect(parseMoney("₹-10")?.minor).toBe(-BigInt("1000"));
    expect(parseMoney("1,00,00,000")?.minor).toBe(BigInt("1000000000"));
    expect(parseMoney("12.5cr.")?.minor).toBe(-BigInt("1250"));
  });

  it("blank is null; anything unreadable throws instead of becoming NaN or 0", () => {
    expect(parseMoney("")).toBeNull();
    expect(parseMoney("   ")).toBeNull();
    expect(parseMoney(undefined)).toBeNull();
    for (const bad of ["abc", "1,0,0", "1.234", "(500) Cr", "-500 Dr", "--5", "(-5)", "1e5", "12,34", "1,000,00"]) {
      expect(() => parseMoney(bad), bad).toThrow(MoneyParseError);
    }
    expect(() => parseMoney("99999999999999999999")).toThrow(/64-bit/);
  });

  it("minorToMajor is exact for 2-decimal rupees", () => {
    expect(minorToMajor(BigInt("11800000"))).toBe(118000);
    expect(minorToMajor(-BigInt("50001"))).toBe(-500.01);
  });

  it("AC-MIG-02b: format then parse returns the same value for 10,000 random amounts", () => {
    let seed = 0x2f6e2b1;
    const rand = () => {
      // Deterministic xorshift so a failure is reproducible.
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const groupings: FormatMinorOptions["grouping"][] = ["indian", "western", "none"];
    const negatives: FormatMinorOptions["negative"][] = ["minus", "brackets", "drcr"];
    for (let i = 0; i < 10_000; i += 1) {
      const digits = 1 + Math.floor(rand() * 15);
      let abs = BigInt("0");
      for (let d = 0; d < digits; d += 1) abs = abs * BigInt("10") + BigInt(Math.floor(rand() * 10));
      const minor = rand() < 0.5 ? -abs : abs;
      const opts: FormatMinorOptions = {
        grouping: groupings[Math.floor(rand() * 3)],
        negative: negatives[Math.floor(rand() * 3)],
        symbol: rand() < 0.5,
      };
      const text = formatMinor(minor, opts);
      expect(parseMoney(text)?.minor, `${text} ${JSON.stringify(opts)}`).toBe(minor);
    }
  });
});

describe("MIG-02 date parsing", () => {
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  it("reads each declared format, including Tally YYYYMMDD", () => {
    expect(iso(parseDate("04/01/2025", "DD/MM/YYYY"))).toBe("2025-01-04");
    expect(iso(parseDate("04/01/2025", "MM/DD/YYYY"))).toBe("2025-04-01");
    expect(iso(parseDate("13/04/2025", "DD/MM/YYYY"))).toBe("2025-04-13");
    expect(iso(parseDate("13-04-2025", "DD/MM/YYYY"))).toBe("2025-04-13");
    expect(iso(parseDate("2025-04-13", "YYYY-MM-DD"))).toBe("2025-04-13");
    expect(iso(parseDate("20250401", "YYYYMMDD"))).toBe("2025-04-01");
    // Typed spreadsheet cells arrive as ISO; accepted under any declared format.
    expect(iso(parseDate("2025-04-13", "DD/MM/YYYY"))).toBe("2025-04-13");
  });

  it("rejects invalid, mismatched, blank or undeclared dates; never falls back to today", () => {
    expect(() => parseDate("13/04/2025", "MM/DD/YYYY")).toThrow(DateParseError);
    expect(() => parseDate("31/02/2025", "DD/MM/YYYY")).toThrow(DateParseError);
    expect(() => parseDate("20250231", "YYYYMMDD")).toThrow(DateParseError);
    expect(() => parseDate("20250401", "DD/MM/YYYY")).toThrow(DateParseError);
    expect(() => parseDate("April 1, 2025", "DD/MM/YYYY")).toThrow(DateParseError);
    expect(() => parseDate("", "DD/MM/YYYY")).toThrow(/missing/);
    expect(() => parseDate("13/04/2025", undefined)).toThrow(/no date format was declared/);
    expect(() => parseDate("13/04/2025", "D/M/Y" as never)).toThrow(/no date format was declared/);
  });
});
