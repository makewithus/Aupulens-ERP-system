/**
 * LOC-01 unit + AC-CP-02 static verification tests.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import eslintConfig from "@/eslint.config.mjs";
import {
  buildInitialCountryPack,
  CountryPackError,
  defaultStandardForPack,
  getBuiltInPack,
  listBuiltInPacks,
  normalizeCountryToPackId,
  resolveAccountingStandard,
} from "@/lib/country-packs";

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("LOC-01 country-pack contracts and AC-CP-02", () => {
  it("exposes IN (active) and US (provision) packs with distinct presentation and tax/payroll hooks", () => {
    const packs = listBuiltInPacks();
    expect(packs.map((p) => p.packId)).toEqual(["IN", "US"]);

    const inPack = getBuiltInPack("IN");
    expect(inPack.status).toBe("active");
    expect(inPack.supportedStandards).toEqual(["IND_AS", "IGAAP"]);
    expect(inPack.presentation.currency).toBe("INR");
    expect(inPack.presentation.digitGrouping).toBe("lakh_crore");
    expect(inPack.presentation.fiscalYearDefault).toEqual({
      startMonth: 4,
      startDay: 1,
      configurable: false,
    });
    expect(inPack.taxEngines.indirect.rateTables).toEqual(["gst_rates", "hsn_sac"]);
    expect(inPack.agents.neverAutonomous).toContain("file_gst_return");

    const usPack = getBuiltInPack("US");
    expect(usPack.status).toBe("provision");
    expect(usPack.supportedStandards).toEqual(["US_GAAP"]);
    expect(usPack.presentation.currency).toBe("USD");
    expect(usPack.presentation.digitGrouping).toBe("thousands_millions");
  });

  it("validates pack/standard pairs and rejects incompatible combinations", () => {
    expect(defaultStandardForPack("IN")).toBe("IND_AS");
    expect(resolveAccountingStandard("IN", "IGAAP")).toBe("IGAAP");
    expect(resolveAccountingStandard("US")).toBe("US_GAAP");

    expect(() => getBuiltInPack("GB")).toThrowError(CountryPackError);
    expect(() => resolveAccountingStandard("IN", "US_GAAP")).toThrowError(CountryPackError);
    expect(() => resolveAccountingStandard("US", "IND_AS")).toThrowError(CountryPackError);

    expect(normalizeCountryToPackId(undefined)).toBe("IN");
    expect(normalizeCountryToPackId("India")).toBe("IN");
    expect(normalizeCountryToPackId("United States")).toBe("US");
    expect(buildInitialCountryPack("India")).toEqual({
      packId: "IN",
      version: 1,
      accountingStandard: "IND_AS",
    });
    expect(buildInitialCountryPack("United States")).toEqual({
      packId: "US",
      version: 1,
      accountingStandard: "US_GAAP",
    });
  });

  it("AC-CP-02: finance and tax modules contain zero country-code branches outside lib/country-packs/", () => {
    const repoRoot = process.cwd();
    const countryBranchPattern =
      /(?:['"](?:IN|US|India|United States|USA)['"]\s*[!=]==?|[!=]==?\s*['"](?:IN|US|India|United States|USA)['"]|case\s+['"](?:IN|US|India|United States|USA)['"]\s*:)/;

    const dirs = [
      path.join(repoRoot, "lib", "accounting"),
      path.join(repoRoot, "lib", "tax"),
      path.join(repoRoot, "app", "api", "finance"),
      path.join(repoRoot, "app", "api", "tax"),
      path.join(repoRoot, "app", "api", "v1"),
    ];

    const violations: string[] = [];
    for (const dir of dirs) {
      for (const file of collectTsFiles(dir)) {
        const text = fs.readFileSync(file, "utf-8");
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (countryBranchPattern.test(line)) {
            violations.push(`${path.relative(repoRoot, file)}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it("AC-CP-02 lint rule rejects a country-code branch inside finance modules", async () => {
    const { ESLint } = await import("eslint");
    const eslint = new ESLint({ overrideConfigFile: path.join(process.cwd(), "eslint.config.mjs") });
    const [result] = await eslint.lintText(
      `export function fee(country: string) { return country === "IN" ? 18 : 0; }\n`,
      { filePath: path.join(process.cwd(), "lib", "accounting", "__lint_probe__.ts") },
    );
    const messages = result?.messages ?? [];
    expect(messages.some((m) => /CP-P1|getPack|no country code branches/i.test(m.message))).toBe(true);
    expect(Linter).toBeDefined();
  });
});

