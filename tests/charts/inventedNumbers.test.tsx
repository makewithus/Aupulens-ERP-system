/**
 * CH-11 (PRD §63.7): no invented numbers on screens.
 * AC-CH-11b: a numeric literal followed by "%" in JSX text fails the build's tests, outside tests and
 * fixtures and the reviewed allowlist (GST rate labels are tax slabs, not measurements).
 * AC-CH-11a: with no data the SLA and executive pages render "--" or a loading/empty state, never a percentage
 * (static render; the Projects and CRM dashboards need a session and are checked at source level).
 */
import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SLACommandCenter from "@/app/crm/support/sla/page";
import ExecutiveCommandCenter from "@/app/crm/executive/page";

const root = join(__dirname, "..", "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules" || n.startsWith(".")) return [];
    return statSync(p).isDirectory() ? walk(p) : n.endsWith(".tsx") ? [p] : [];
  });
}

/** Reviewed: GST slab labels and the C-11 PO tax label are rates, not measurements; demo routes are CH-14. */
const ALLOWED: Record<string, RegExp> = {
  "app/sales/products/popup/ProductPopup.tsx": /^\s*(0|0\.25|3|5|12|18|28)%( — Nil \/ Exempt)?\s*$/,
  "app/sales/sale-orders/popup/SaleOrderPopup.tsx": /^Taxes \(18%\):$/,
  "components/finance/purchase-orders/PurchaseOrderPopupContent.tsx": /^Tax \(18%\)$/,
  "app/ui-kit/page.dev.tsx": /./,
  "app/charts-demo/page.dev.tsx": /./,
};

describe("CH-11 invented numbers", () => {
  it("AC-CH-11b: no numeric literal followed by % in JSX text under app/ or components/", () => {
    const hits: string[] = [];
    for (const f of [...walk(join(root, "app")), ...walk(join(root, "components"))]) {
      const rel = relative(root, f).split(sep).join("/");
      // Comments are not JSX text; strip them so a doc comment that says "100%" is not a hit.
      const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      for (const m of src.matchAll(/>([^<>{}]*?\b\d+(?:\.\d+)?%[^<>{}]*)</g)) {
        const text = m[1].trim();
        if (ALLOWED[rel]?.test(text)) continue;
        hits.push(`${rel}: ${text}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the known invented values are gone", () => {
    expect(read("app/projects/dashboard/page.tsx")).not.toMatch(/91\.8|total > 0 \? 100 : 0|completed \* 10/);
    expect(read("app/crm/dashboard/page.tsx")).not.toMatch(/"100%"/);
    expect(read("app/crm/executive/page.tsx")).not.toMatch(/setTimeout|rate: 94|score: 88|accuracy: 92/);
    expect(read("app/crm/support/sla/page.tsx")).not.toMatch(/96\.4|4\.2h|Mocked/);
    expect(read("lib/crm/expansionForecast.ts")).toMatch(/: null;/); // no renewals → null, shown as "--"
  });

  it("AC-CH-11a: before any data the SLA and executive pages show -- or a loading mark, never a percentage", () => {
    for (const Page of [SLACommandCenter, ExecutiveCommandCenter]) {
      const html = renderToStaticMarkup(<Page />);
      expect(html).not.toMatch(/\d%/);
    }
    expect(renderToStaticMarkup(<SLACommandCenter />)).toContain(">--<");
  });
});
