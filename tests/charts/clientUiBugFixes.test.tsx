import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, startOfDay, startOfMonth, startOfWeek } from "date-fns";
import { Package } from "lucide-react";
import { axisLabels, resolveMonthGridDayState } from "@/components/charts/AnalyticsExplorerChart";
import {
  DashboardActionGroup,
  DASHBOARD_ACTION_BUTTON_CLASS,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { DashboardBreadcrumbs } from "@/components/dashboard/DashboardBreadcrumbs";
import { StatCard } from "@/components/admin/StatCard";
import { buildDashboardBreadcrumbs } from "@/lib/navigation/breadcrumbs";

const root = path.resolve(__dirname, "../..");
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

describe("Client fix #1: Graph dual-month calendar never selects a single date twice", () => {
  it("keeps June 4 highlighted only in June 2026 and never duplicated in May 2026 trailing days", () => {
    const may = new Date(2026, 4, 1);
    const june = addMonths(may, 1);
    const draft = {
      from: new Date(2026, 4, 6).getTime(),
      to: new Date(2026, 5, 4).getTime(),
    };
    const lo = new Date(2025, 10, 1).getTime();
    const hi = new Date(2026, 10, 30).getTime();

    const collectVisibleSelectedDates = (monthDate: Date) => {
      const days = eachDayOfInterval({
        start: startOfWeek(startOfMonth(monthDate)),
        end: endOfWeek(endOfMonth(monthDate)),
      });
      return days
        .map((d) => ({ key: format(d, "yyyy-MM-dd"), state: resolveMonthGridDayState(d, monthDate, draft, lo, hi) }))
        .filter((item) => item.state.inMonth && item.state.isEdge)
        .map((item) => item.key);
    };

    const mayEdges = collectVisibleSelectedDates(may);
    const juneEdges = collectVisibleSelectedDates(june);

    expect(mayEdges).toEqual(["2026-05-06"]);
    expect(juneEdges).toEqual(["2026-06-04"]);

    // Explicitly verify June 4 inside May's grid is outside-month and unhighlighted
    const june4StateInMay = resolveMonthGridDayState(new Date(2026, 5, 4), may, draft, lo, hi);
    expect(june4StateInMay).toEqual({
      inMonth: false,
      isToday: false,
      isEdge: false,
      isInRange: false,
      isDisabled: true,
    });

    // Boundary date May 31 inside June's leading week must likewise never highlight in June
    const singleBoundaryDraft = { from: startOfDay(new Date(2026, 4, 31)).getTime() };
    expect(resolveMonthGridDayState(new Date(2026, 4, 31), june, singleBoundaryDraft, lo, hi).isEdge).toBe(false);
    expect(resolveMonthGridDayState(new Date(2026, 4, 31), may, singleBoundaryDraft, lo, hi).isEdge).toBe(true);
  });
});

describe("Client fix #2: Consistent equal-width responsive dashboard action button groups", () => {
  it("renders uniform right-aligned single-row flex on desktop and equal-column grid on smaller screens", () => {
    const html3 = renderToStaticMarkup(
      <DashboardActionGroup count={3}>
        <button type="button" className={DASHBOARD_ACTION_BUTTON_CLASS}>Add Employee</button>
        <button type="button" className={DASHBOARD_ACTION_BUTTON_CLASS}>Run Payroll</button>
        <button type="button" className={DASHBOARD_ACTION_BUTTON_CLASS}>Leave Approvals</button>
      </DashboardActionGroup>,
    );
    expect(html3).toContain("sm:grid-cols-3");
    expect(html3).toContain("xl:flex xl:w-auto xl:flex-nowrap xl:items-center xl:justify-end");
    expect(html3).toContain("h-9 w-full justify-center");

    const html4 = renderToStaticMarkup(
      <DashboardActionGroup count={4}>
        <button type="button" className={DASHBOARD_ACTION_BUTTON_CLASS}>A</button>
      </DashboardActionGroup>,
    );
    expect(html4).toContain("sm:grid-cols-2 lg:grid-cols-4");
    expect(html4).toContain("xl:flex");
  });

  it.each([
    "app/hr/dashboard/page.tsx",
    "app/sales/dashboard/page.tsx",
    "app/sales/summary/page.tsx",
    "app/inventory/dashboard/page.tsx",
    "app/manufacturing/dashboard/page.tsx",
    "app/crm/dashboard/page.tsx",
    "app/projects/dashboard/page.tsx",
    "app/admin/dashboard/page.tsx",
    "app/finance/summary/page.tsx",
    "app/crm/campaigns/dashboard/page.tsx",
    "app/admin/analytics/page.tsx",
    "app/inventory/analytics/page.tsx",
    "app/finance/analytics/page.tsx",
    "app/sales/visualization/page.tsx",
    "app/crm/reports/page.tsx",
  ])("%s uses shared DashboardActionGroup and uniform button sizing", (file) => {
    const src = readSource(file);
    expect(src).toContain("DashboardActionGroup");
    expect(src).toContain("DASHBOARD_ACTION_BUTTON_CLASS");
  });
});

describe("Client fix #3: Clean borderless Back navigation cue in global dashboard header", () => {
  it("renders a subtle borderless ArrowLeft + Back button consistent with minimal header links", () => {
    const src = readSource("components/dashboard/DashboardHeader.tsx");
    expect(src).toContain('variant="ghost"');
    expect(src).toContain("ArrowLeft");
    expect(src).toContain('aria-label="Go back to previous page"');
    expect(src).toContain(">Back<");
  });
});

describe("Client fix #4: Hierarchical clickable breadcrumbs across modules", () => {
  it("builds clickable Home > Module > Subcategory > Current Page trails with or without explicit breadcrumbs", () => {
    const trail = buildDashboardBreadcrumbs({
      pathname: "/finance/analytics",
      sidebarSections: [
        {
          title: "ANALYTICS",
          items: [{ title: "Financial Analytics", href: "/finance/analytics" }],
        },
      ],
      explicitBreadcrumbs: [
        { label: "Finance", href: "/finance/summary" },
        { label: "Analytics & Visualizations" },
      ],
      userRole: "admin",
    });

    expect(trail).toEqual([
      { label: "Home", href: "/admin/dashboard" },
      { label: "Finance", href: "/finance/summary" },
      { label: "Analytics", href: undefined },
      { label: "Analytics & Visualizations" },
    ]);

    // Shared layouts (CRM/HR) without explicit breadcrumbs automatically resolve sidebar section & nested detail hierarchy
    const crmTrail = buildDashboardBreadcrumbs({
      pathname: "/crm/opportunities/507f1f77bcf86cd799439011",
      sidebarSections: [
        {
          title: "PIPELINE",
          items: [{ title: "Opportunities", href: "/crm/opportunities" }],
        },
      ],
      userRole: "sales",
    });
    expect(crmTrail).toEqual([
      { label: "Home", href: "/crm/dashboard" },
      { label: "CRM", href: "/crm/dashboard" },
      { label: "Pipeline", href: undefined },
      { label: "Opportunities", href: "/crm/opportunities" },
      { label: "Details" },
    ]);

    const markup = renderToStaticMarkup(<DashboardBreadcrumbs items={trail} />);
    expect(markup).toContain('aria-label="Breadcrumb"');
    expect(markup).toContain('href="/admin/dashboard"');
    expect(markup).toContain('href="/finance/summary"');
    expect(markup).toContain('aria-current="page"');
  });
});

describe("Client fix #5: AnalyticsExplorerChart Day / Week / Month interval ticks & linear area rendering", () => {
  it("formats Monthly interval ticks as Month+Year (never '1 Sep', '1 Oct', '1 Nov')", () => {
    const sep = new Date(2026, 8, 1).getTime();
    const oct = new Date(2026, 9, 1).getTime();
    const nov = new Date(2026, 10, 1).getTime();
    const novEnd = new Date(2026, 10, 29).getTime();

    const labels = axisLabels(
      [{ t: sep }, { t: oct }, { t: nov }],
      { from: sep, to: novEnd },
      "month",
    );

    expect(Array.from(labels.values())).toEqual(["Sep '26", "Oct '26", "Nov '26"]);
  });

  it("uses linear area geometry with point markers on sparse intervals to prevent cubic spline muddying", () => {
    const src = readSource("components/charts/AnalyticsExplorerChart.tsx");
    const areaStart = src.indexOf('{type === "area" &&');
    const lineStart = src.indexOf('{type === "line" &&');
    const areaSection = src.slice(areaStart, lineStart);
    expect(areaSection).not.toContain('type="monotone"');
    expect(areaSection).toContain('type="linear"');
    expect(areaSection).toContain("visible.length <= 16");
  });
});

describe("Client fix #6: Minimal borderless ERP breadcrumbs & HR Quick Operations natural fill", () => {
  it("renders clean breadcrumbs with no bottom divider line, no box pills, and no home icon", () => {
    const markup = renderToStaticMarkup(
      <DashboardBreadcrumbs
        items={[
          { label: "Home", href: "/admin/dashboard" },
          { label: "Admin", href: "/admin/dashboard" },
          { label: "Overview" },
        ]}
      />,
    );
    expect(markup).not.toContain("border-b");
    expect(markup).not.toContain("lucide-house");
    expect(markup).not.toContain("bg-muted/50 px-2.5");
    expect(markup).toContain('aria-current="page"');
  });

  it("pairs compact HR Quick Operations with Pending Leave Approvals so buttons never stretch tall or leave blank voids", () => {
    const hrSrc = readSource("app/hr/dashboard/page.tsx");
    expect(hrSrc).not.toContain("auto-rows-fr");
    expect(hrSrc).toContain("lg:col-span-7 flex flex-col gap-6");
    expect(hrSrc).toContain("lg:col-span-5 flex flex-col gap-6");
  });
});

describe("Client fix #7: Uniform plain-border KPI cards with colorful icons across ALL dashboards", () => {
  it("renders StatCard with uniform height, balanced value typography across short and currency numbers, trend change badge, and colorful icon badge", () => {
    const currencyMarkup = renderToStaticMarkup(
      <StatCard
        title="Inventory Valuation"
        value="₹88,11,700"
        subtitle="Asset balance"
        change={{ value: "+12.4%", isPositive: true, label: "vs prior 30d" }}
        icon={Package}
        iconTone="success"
      />,
    );
    const shortCountMarkup = renderToStaticMarkup(
      <StatCard
        title="Active SKU Catalog"
        value="11"
        subtitle="91% fulfillment rate"
        icon={Package}
        iconTone="info"
      />,
    );
    expect(currencyMarkup).toContain("h-full flex flex-col");
    expect(currencyMarkup).toContain("text-2xl sm:text-[30px]");
    expect(currencyMarkup).toContain("+12.4%");
    expect(currencyMarkup).toContain("vs prior 30d");
    expect(shortCountMarkup).toContain("text-2xl sm:text-[30px]");
    expect(currencyMarkup).toContain("border-emerald-500/30 bg-emerald-500/10 text-emerald-500");
    expect(currencyMarkup).not.toContain("border-l-4");
  });

  it("removes left accent stripe from Finance StatCard by delegating to unified StatCard", () => {
    const finCardSrc = readSource("components/finance/StatCard.tsx");
    expect(finCardSrc).toContain("AdminStatCard");
    expect(finCardSrc).not.toContain("border-l-4");
  });

  it.each([
    "components/sales/pipeline/PipelineStats.tsx",
    "app/crm/dashboard/page.tsx",
    "app/manufacturing/dashboard/page.tsx",
    "app/projects/dashboard/page.tsx",
    "app/crm/campaigns/dashboard/page.tsx",
    "app/crm/ai/dashboard/page.tsx",
    "components/admin/DashboardStats.tsx",
    "components/inventory/InventoryCharts.tsx",
    "app/admin/users/page.tsx",
    "app/crm/pipeline/page.tsx",
    "app/finance/accounting/chart-of-accounts/page.tsx",
    "app/finance/accounting/period-closing/page.tsx",
    "app/hr/departments/page.tsx",
    "app/hr/employees/page.tsx",
    "app/hr/performance/page.tsx",
    "app/inventory/alerts/page.tsx",
    "app/inventory/batch/page.tsx",
    "app/inventory/orders/page.tsx",
    "app/inventory/operations/deliveries/page.tsx",
    "app/inventory/operations/manufacturing/page.tsx",
    "app/inventory/operations/receipts/page.tsx",
    "app/manufacturing/air-freight/page.tsx",
    "app/manufacturing/reports/page.tsx",
  ])("%s uses plain StatCard with colorful icons and zero wireframe SVG animations", (file) => {
    const src = readSource(file);
    expect(src).toContain("StatCard");
    expect(src).toContain("iconTone");
    expect(src).not.toContain("UsersGraph");
    expect(src).not.toContain("ActivePulse");
    expect(src).not.toContain("InactiveOrbit");
  });
});

describe("Client fix #8: Consistent ERP heading hierarchy & Lens AI branding", () => {
  it("uses shared typography tokens and adds missing eyebrows/subheadings on PipelineHeader & CRM pages", () => {
    expect(PAGE_EYEBROW_CLASS).toContain("text-[11px]");
    expect(PAGE_TITLE_CLASS).toContain("text-3xl sm:text-4xl font-normal");
    expect(PAGE_SUBTITLE_CLASS).toContain("text-sm");

    const pipelineHeaderSrc = readSource("components/sales/pipeline/PipelineHeader.tsx");
    expect(pipelineHeaderSrc).toContain("PAGE_TITLE_CLASS");
    expect(pipelineHeaderSrc).toContain("Sales · Pipeline");
    expect(pipelineHeaderSrc).not.toContain("font-black");

    const crmAiSrc = readSource("app/crm/ai/dashboard/page.tsx");
    expect(crmAiSrc).toContain("PAGE_TITLE_CLASS");
    expect(crmAiSrc).toContain("Lens AI Intelligence");
  });

  it("renames all Aupulens AI / Aupulens Copilot UI labels to Lens AI", () => {
    const files = [
      "components/dashboard/AiSidebar.tsx",
      "components/dashboard/AIAgentPanel.tsx",
      "components/dashboard/HeaderActions.tsx",
      "app/admin/ai-assistant/page.tsx",
    ];
    for (const f of files) {
      const src = readSource(f);
      expect(src).not.toContain("Aupulens AI");
      expect(src).not.toContain("Aupulens Copilot");
      expect(src).toContain("Lens AI");
    }
  });
});

describe("Client fix #9: SignInForm does not trap SessionRequired error on credentials login", () => {
  it("passes safe callbackUrl into credentials signIn, cleans ?error=SessionRequired from URL, and resolves auth error codes", () => {
    const src = readSource("components/auth/SignInForm.tsx");
    expect(src).toContain("callbackUrl: targetCallbackUrl");
    expect(src).toContain('errorParam === "SessionRequired"');
    expect(src).toContain("resolveAuthErrorMessage(result.error)");
    expect(src).toContain('result.error !== "SessionRequired"');
  });
});

describe("Client fix #10: Header module order, Admin in UserNav menu, Admin % badge placement, and global heading scale", () => {
  it("orders header tabs as Sales, Finance, Inventory first and removes Admin from header tabs into UserNav", () => {
    const headerSrc = readSource("components/dashboard/DashboardHeader.tsx");
    const modulesMatch = headerSrc.match(/const MODULES = \[([\s\S]*?)\];/);
    expect(modulesMatch).toBeTruthy();
    const modulesBlock = modulesMatch![1];
    const salesPos = modulesBlock.indexOf('id: "sales"');
    const financePos = modulesBlock.indexOf('id: "finance"');
    const inventoryPos = modulesBlock.indexOf('id: "inventory"');
    expect(salesPos).toBeGreaterThan(-1);
    expect(financePos).toBeGreaterThan(salesPos);
    expect(inventoryPos).toBeGreaterThan(financePos);
    expect(modulesBlock).not.toContain('id: "admin"');
    expect(headerSrc).toContain('? "/admin/dashboard"');

    const userNavSrc = readSource("components/dashboard/UserNav.tsx");
    expect(userNavSrc).toContain("adminHref");
    expect(userNavSrc).toContain(">Admin<");
  });

  it("places Admin KPI % trend badges in the bottom-right corner aligned with subtitle and distributes Financial Health evenly", () => {
    const statCardSrc = readSource("components/admin/StatCard.tsx");
    expect(statCardSrc).toContain("bottomRight");

    const statsSrc = readSource("components/admin/DashboardStats.tsx");
    expect(statsSrc).toContain("auto-rows-fr items-stretch");
    expect(statsSrc).toContain("bottomRight={");

    const chartsSrc = readSource("components/admin/DashboardCharts.tsx");
    expect(chartsSrc).toContain("divide-y divide-border/50");
    expect(chartsSrc).not.toContain("justify-between font-mono space-y-6");
  });

  it.each([
    "app/admin/users/page.tsx",
    "app/crm/pipeline/page.tsx",
    "app/finance/accounting/chart-of-accounts/page.tsx",
    "app/hr/employees/page.tsx",
    "app/inventory/stock/page.tsx",
    "app/sales/products/page.tsx",
  ])("%s uses normalized canonical display typography without legacy 56px/font-black titles", (file) => {
    const src = readSource(file);
    const h1Tags = src.match(/<h1\b[^>]*>/g) ?? [];
    expect(h1Tags.length).toBeGreaterThan(0);
    for (const tag of h1Tags) {
      expect(tag).not.toContain("md:text-[56px]");
      expect(tag).not.toContain("font-black");
    }
    expect(src).toContain("text-3xl sm:text-4xl font-normal");
  });
});

describe("Client fix #11: Borderless UserNav trigger click state & real module warmup behind Preloader", () => {
  it("removes harsh focus-visible ring square from UserNav avatar trigger button", () => {
    const src = readSource("components/dashboard/UserNav.tsx");
    expect(src).toContain("focus-visible:ring-0");
    expect(src).toContain("focus-visible:outline-none");
  });

  it("warms module routes and dashboard APIs in cachedFetch behind Preloader before showing workspace", () => {
    const preloaderSrc = readSource("components/ui/Preloader.tsx");
    expect(preloaderSrc).toContain("waitForReady");
    expect(preloaderSrc).toContain("readySettled");

    const warmupSrc = readSource("lib/boot/warmupWorkspace.ts");
    expect(warmupSrc).toContain('"/api/admin/dashboard"');
    expect(warmupSrc).toContain('"/api/sales/summary"');
    expect(warmupSrc).toContain('"/api/finance/summary"');
    expect(warmupSrc).toContain('"/api/inventory/summary"');
    expect(warmupSrc).toContain('"/api/hr/summary"');
    expect(warmupSrc).toContain("router?.prefetch");

    const signInSrc = readSource("components/auth/SignInForm.tsx");
    expect(signInSrc).toContain("warmupWorkspace");
    expect(signInSrc).toContain("waitForReady={warmupPromise}");
    expect(signInSrc).toContain("router.replace(");
    expect(signInSrc).not.toContain("window.location.href = safeCallback");

    const homeSrc = readSource("app/page.tsx");
    expect(homeSrc).toContain("warmupWorkspace");
    expect(homeSrc).toContain("waitForReady={warmupPromise}");

    const adminDashSrc = readSource("app/admin/dashboard/page.tsx");
    expect(adminDashSrc).not.toContain("noCache: true");
  });

  it("uses full-module wave warmup with real Preloader pacing, zero-skeleton cache hydration, readable dark badges, and balanced Admin/Manufacturing grids", () => {
    const cacheSrc = readSource("lib/api/cachedFetch.ts");
    expect(cacheSrc).toContain("__aupulensFetchCache");
    expect(cacheSrc).toContain("DEFAULT_TTL = 180_000");
    expect(cacheSrc).toContain("peekCachedJson");

    const warmupSrc = readSource("lib/boot/warmupWorkspace.ts");
    expect(warmupSrc).toContain("resolveLandingModuleKey");
    expect(warmupSrc).toContain("runWaveWarmup");
    expect(warmupSrc).toContain("maxWaitMs = 15000");
    expect(warmupSrc).toContain('"/finance/summary"');
    expect(warmupSrc).not.toContain('"/finance/dashboard"');
    expect(warmupSrc).toContain('"/api/crm/health"');
    expect(warmupSrc).toContain('"/api/sales/visualization?type=orders_trend&dateRange=365"');
    expect(warmupSrc).toContain("onProgress");

    const switcherSrc = readSource("components/dashboard/WorkspaceSwitcher.tsx");
    expect(switcherSrc).toContain("cachedFetch");
    expect(switcherSrc).not.toContain('fetch("/api/auth/my-workspaces")');

    const modulesHookSrc = readSource("components/dashboard/hooks/useEnabledModules.ts");
    expect(modulesHookSrc).toContain("cachedFetch");
    expect(modulesHookSrc).toContain("peekCachedJson");
    expect(modulesHookSrc).not.toContain('{ cache: "no-store" }');

    const preloaderSrc = readSource("components/ui/Preloader.tsx");
    expect(preloaderSrc).toContain("speedMs = 40");
    expect(preloaderSrc).toContain("progress = null");
    expect(readSource("components/auth/SignInForm.tsx")).toContain("speedMs={40}");
    expect(readSource("app/page.tsx")).toContain("speedMs={40}");

    const adminDashSrc = readSource("app/admin/dashboard/page.tsx");
    expect(adminDashSrc).toContain("if (forceRefresh)");
    expect(adminDashSrc).toContain("peekCachedJson");

    const statusesSrc = readSource("lib/constants/statuses.ts");
    expect(statusesSrc).not.toMatch(/dark:bg-(green|emerald|lime|blue|sky|cyan|indigo|teal|red|rose|amber|yellow|orange|purple|violet|pink)-(700|800|900|950)\b/);

    const mfgDashSrc = readSource("app/manufacturing/dashboard/page.tsx");
    expect(mfgDashSrc).toContain("lg:grid-cols-3");
    expect(mfgDashSrc).not.toContain("lg:grid-cols-5");

    const headerSrc = readSource("components/dashboard/DashboardHeader.tsx");
    expect(headerSrc).not.toContain("return filtered.length ? filtered : MODULES;");
    expect(headerSrc).not.toContain("return filtered.length ? filtered : MASTER_MODULES;");
    expect(headerSrc).toContain("if (!enabledModules || enabledModules.length === 0) return MODULES;");
  });
});
