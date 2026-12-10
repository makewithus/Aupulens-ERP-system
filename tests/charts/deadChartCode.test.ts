/**
 * CH-14 (PRD §63.7).
 * AC-CH-14a: /charts-demo, /charts and /ui-kit are development-only: their pages are `page.dev.tsx`, which
 *   next.config's pageExtensions recognise only outside production, so `next build` emits no such route
 *   (checked on the build output at batch end; this test pins the mechanism).
 * AC-CH-14b: Math.random appears in no chart, dashboard, analytics or report file.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.(tsx?|jsx?)$/.test(e.name) ? [path.join(dir, e.name).split(path.sep).join("/")] : []));
const ALL = [...files("app"), ...files("components"), ...files("lib")];

describe("CH-14 dead and demo chart code", () => {
  it("AC-CH-14a: the demo routes have no production page file and pageExtensions drops dev pages in production", () => {
    for (const route of ["app/charts-demo", "app/charts", "app/ui-kit"]) {
      expect(fs.existsSync(`${route}/page.dev.tsx`), route).toBe(true);
      expect(fs.readdirSync(route).filter((f) => /^page\.(tsx|ts|jsx|js)$/.test(f)), route).toEqual([]);
    }
    const config = fs.readFileSync("next.config.ts", "utf8");
    expect(config).toMatch(/pageExtensions: process\.env\.NODE_ENV === "production" \? \["tsx", "ts", "jsx", "js"\]/);
    // No other dev-only page exists, so nothing else silently disappears from production.
    expect(ALL.filter((f) => f.endsWith("/page.dev.tsx")).sort()).toEqual(["app/charts-demo/page.dev.tsx", "app/charts/page.dev.tsx", "app/ui-kit/page.dev.tsx"]);
  });

  it("AC-CH-14b: no Math.random in chart, dashboard, analytics or report code", () => {
    const chartish = ALL.filter((f) => /chart|dashboard|analytic|visuali[sz]|report|kpi|metric/i.test(f) && !f.endsWith(".dev.tsx"));
    expect(chartish.length).toBeGreaterThan(20);
    expect(chartish.filter((f) => /Math\.random\s*\(/.test(fs.readFileSync(f, "utf8")))).toEqual([]);
  });

  it("the deleted dead chart files stay deleted and nothing imports them", () => {
    const gone = [
      "components/admin/Analytics.tsx", "components/charts/TopModulesBarChart.tsx", "components/crm/CRMLeadChannelsChart.tsx",
      "components/crm/DataFlowTopologyChart.tsx", "components/crm/IntegrationPipelinesChart.tsx", "components/crm/ModuleRegistrationsChart.tsx",
      "components/crm/PipelineTrendChart.tsx", "components/crm/SubsystemTransactionVolumeChart.tsx", "components/inventory/CanvasCharts.tsx",
      "components/finance/FinanceVisualization.tsx", "lib/inventory/warehouseStockView.ts",
    ];
    for (const f of gone) expect(fs.existsSync(f), f).toBe(false);
    const names = gone.map((f) => path.basename(f).replace(/\.tsx?$/, ""));
    const importers = ALL.filter((f) => names.some((n) => new RegExp(`from ['"][^'"]*/${n}['"]`).test(fs.readFileSync(f, "utf8"))));
    expect(importers).toEqual([]);
  });
});
