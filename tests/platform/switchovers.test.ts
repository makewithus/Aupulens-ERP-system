/** PLT-27: the switch-over register gate. No database; runs in CI with `npm test`. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import Organization from "@/models/admin/Organization";
import { defaultKernelSettings, SWITCHOVERS, switchoverProblems } from "@/lib/platform/switchovers";

const ROOT = path.resolve(__dirname, "../..");
const screens = ["app", "components", "hooks"].flatMap((dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && /\.tsx?$/.test(f.name))
    .map((f) => path.relative(ROOT, path.join(f.parentPath, f.name)).replaceAll("\\", "/"))
    .filter((file) => !file.startsWith("app/api/"))
    .map((file) => ({ path: file, source: readFileSync(path.join(ROOT, file), "utf8") })),
);
const flags = Object.keys(Organization.schema.paths).filter((p) => p.startsWith("settings.kernel."));
const today = new Date().toISOString().slice(0, 10);
const check = (over: Partial<Parameters<typeof switchoverProblems>[0]>, register?: Parameters<typeof switchoverProblems>[1]) =>
  switchoverProblems({ flags: [], today: "2026-12-25", screens: [], ...over }, register);

describe("PLT-27 switch-over register", () => {
  it("this codebase passes: flags registered, no expired removeBy, no screen on a switched module's legacy route", () => {
    expect(flags).toHaveLength(8);
    expect(screens.length).toBeGreaterThan(200);
    expect(switchoverProblems({ flags, today, screens })).toEqual([]);
  });

  it("every registered route exists, and every screen exception is still needed", () => {
    for (const [name, s] of Object.entries(SWITCHOVERS)) {
      for (const route of [...(s.status === "legacy_removed" ? [] : s.legacyRoutes), ...s.newRoutes]) {
        expect(existsSync(path.join(ROOT, "app", route.replace(/^\/api\/v2\/docs\/.+/, "/api/v2/docs/[type]"))), `${name}: ${route}`).toBe(true);
      }
      for (const [file] of Object.entries(s.screenExceptions ?? {})) {
        const source = screens.find((x) => x.path === file)?.source ?? "";
        expect(s.legacyRoutes.some((route) => source.includes(route)), `${name}: ${file} no longer calls a legacy route; remove its exception`).toBe(true);
      }
    }
  });

  it("fails on a missing flag, an expired date and a new legacy call; COR-20 covers the payroll screen only", () => {
    expect(check({ flags: ["settings.kernel.treasury.enabled"] })).toEqual([expect.stringContaining("settings.kernel.treasury.enabled")]);
    expect(check({ today: "2027-06-30" })).toEqual([]);
    expect(check({ today: "2027-07-01" })).toContainEqual(expect.stringContaining("hr: removeBy 2027-06-30"));

    const payroll = (file: string, url: string) => check({ screens: [{ path: file, source: `fetch(${url})` }] });
    expect(payroll("app/hr/payroll/page.tsx", '"/api/hr/payroll"')).toEqual([]);
    for (const url of ['"/api/hr/payroll"', "`/api/hr/payroll/${id}`", "'/api/hr/payroll?month=1'"]) expect(payroll("app/hr/new/page.tsx", url), url).toHaveLength(1);
    expect(payroll("app/hr/new/page.tsx", '"/api/hr/payroll-export"')).toEqual([]);
    // A module still in shadow may use its old routes.
    expect(check({ screens: [{ path: "app/projects/x/page.tsx", source: 'fetch("/api/projects")' }] })).toEqual([]);
  });

  it("defaultKernelSettings turns on exactly the switched modules, as a fresh object each time", () => {
    const on = { enabled: true };
    expect(defaultKernelSettings()).toEqual({ inventory: on, procurement: on, sales: on, hr: on, manufacturing: on, crm: on });
    expect(defaultKernelSettings()).not.toBe(defaultKernelSettings());
  });
});
