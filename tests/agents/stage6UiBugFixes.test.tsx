/**
 * Bug-to-test regressions for Stage 6 Chrome DevTools audit findings:
 * - High: Mobile nav drawer outside-click & Escape handling, z-50 stacking, non-Sales fallback
 * - Medium: Period Closing modal stepper wrapping, CloseCockpitPanel formatting & overflow toggles
 * - Medium: Journal Entries visible row View/Delete buttons + accessible labels + Select aria-labels
 * - Medium: RecordPage/RecordInspectorPanel heading hierarchy & no nested <main>, Bills/Expenses H1 + contrast
 * - Low: Expense category options include office_supplies + custom fallback, Admin AI Policies mobile wrap + no backticks
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { humanizeCloseDetail, humanizeSnakeLabel } from "@/lib/finance/formatCloseText";

const ROOT = path.resolve(__dirname, "../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Stage 6 Chrome audit regressions", () => {
  it("DashboardHeader closes mobile nav cleanly on hamburger re-click/Escape, avoids z-30 overlap, and does not force Sales on /inbox", () => {
    const src = readSrc("components/dashboard/DashboardHeader.tsx");
    expect(src).toContain("mobileToggleRef");
    expect(src).toContain("createPortal");
    expect(src).toContain('e.key === "Escape"');
    expect(src).toMatch(/sticky top-0 z-50/);
    expect(src).not.toContain("setPreviewModuleId(currentMod?.id || visibleMasterModules[0]?.id || null)");
  });

  it("Global dark mode tokens & shared navigation/date controls satisfy accessible contrast & naming", () => {
    const css = readSrc("app/globals.css");
    const darkBlock = css.slice(css.indexOf(".dark {"));
    expect(darkBlock).not.toContain("--tertiary-foreground: #525252");

    const tabs = readSrc("components/dashboard/ModuleTabs.tsx");
    expect(tabs).not.toContain("text-muted-foreground/80");

    const globalSearch = readSrc("components/dashboard/GlobalSearch.tsx");
    expect(globalSearch).toContain("⌘K");
    expect(globalSearch).toContain('aria-label="⌘K Open command bar"');

    const searchInput = readSrc("components/SearchInput.tsx");
    expect(searchInput).toContain("useId");
  });

  it("Period Closing wraps detail stepper away from Close button and removes low-contrast /45 counter", () => {
    const src = readSrc("app/finance/accounting/period-closing/page.tsx");
    expect(src).not.toContain("text-muted-foreground/45");
    expect(src).not.toContain("text-muted-foreground/80");
    expect(src).toContain("flex-wrap items-center gap-x-1 gap-y-1.5");
    expect(src).toMatch(/flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full/);
  });

  it("Journal Entries has visible accessible View/Delete buttons and labeled filter controls", () => {
    const src = readSrc("app/finance/accounting/journal-entries/page.tsx");
    expect(src).not.toContain("sm:opacity-0");
    expect(src).toContain('aria-label="Filter by voucher type"');
    expect(src).toContain('aria-label="Filter by status"');
    expect(src).toContain("View journal entry");
    expect(src).toContain("Delete journal entry");
    expect(src).toContain('id="je-search"');
  });

  it("RecordPage avoids nested <main> inside DashboardLayout and Bills/Expenses use <h1> without /45 contrast", () => {
    const recordPage = readSrc("components/patterns/RecordPage.tsx");
    expect(recordPage).not.toContain("<main ");
    expect(recordPage).toContain("headingLevel");

    const inspector = readSrc("components/finance/RecordInspectorPanel.tsx");
    expect(inspector).toContain("scrollIntoView");
    expect(inspector).toContain('headingLevel="h2"');

    const bills = readSrc("app/finance/bills/page.tsx");
    expect(bills).not.toContain("<h3 ");
    expect(bills).toContain("<h1 ");
    expect(bills).not.toContain("text-muted-foreground/45");

    const expenses = readSrc("app/finance/expenses/page.tsx");
    expect(expenses).not.toContain("<h3 ");
    expect(expenses).toContain("<h1 ");
    expect(expenses).not.toContain("text-muted-foreground/45");
  });

  it("Expense category selector handles office_supplies without rendering blank and Admin AI Policies wraps cleanly on mobile", () => {
    const expPopup = readSrc("components/accounting/ExpensePopupContent.tsx");
    expect(expPopup).toContain('value="office_supplies"');

    const aiPolicies = readSrc("app/admin/ai-policies/page.tsx");
    expect(aiPolicies).not.toContain("`strictest-wins`");
    expect(aiPolicies).toContain("flex-wrap");
  });

  it("humanizeCloseDetail formats raw rupee totals, snake_case flags, and removes raw backticks cleanly", () => {
    expect(humanizeSnakeLabel("hard_blocker")).toBe("Hard blocker");
    expect(humanizeSnakeLabel("minor_exception")).toBe("Minor exception");
    const formatted = humanizeCloseDetail(
      "left 15000000 vs right 0, difference 15000000 (tolerance 0.01, materiality_configured=false) — 1 difference(s), oldest 0d",
    );
    expect(formatted).toContain("₹1,50,00,000");
    expect(formatted).not.toContain("materiality_configured=false");

    const cockpit = readSrc("components/finance/CloseCockpitPanel.tsx");
    expect(cockpit).toContain("humanizeCloseDetail");
    expect(cockpit).toContain("showAllBlockers");
    expect(cockpit).not.toContain("`SOD_VIOLATION`");

    const proposalCard = readSrc("components/agents/ProposalCard.tsx");
    expect(proposalCard).toContain("ExplainButton");

    const digest = readSrc("lib/agents/digest.ts");
    expect(digest).toContain("createdAt?: string;");

    const homeList = readSrc("lib/finance/homeDecisions.ts");
    expect(homeList).toContain("humanizeCloseTitle");
  });

  it("Stage 7 Chrome UI fixes prevent invoice preview sidebar overlap, duplicate SAVED badges, subtotal mismatch, bottom inspector hiding, and DOM/breadcrumb/chart glitches", () => {
    const invDetail = readSrc("app/sales/invoices/[id]/page.tsx");
    expect(invDetail).toContain("overflow-x-auto max-w-full flow-root");
    // F39 #9/#12 (D47): one PostingStatus, server totals only, semantic destructive button.
    expect(invDetail.match(/<PostingStatus\b/g)).toHaveLength(1);
    expect(invDetail).not.toMatch(/<RecordPage[^>]*\bstatus=/);
    expect(invDetail).toContain("invoice.balanceDue");
    expect(invDetail).not.toMatch(/payments\.reduce|previewTotalAmount/);
    expect(invDetail).not.toMatch(/bg-red-\d+|text-white/);

    const invList = readSrc("app/sales/invoices/page.tsx");
    expect(invList).toContain('id="sales-invoices-search"');
    expect(invList.indexOf("<RecordInspectorPanel")).toBeLessThan(invList.indexOf("<Table>"));

    const pdfRender = readSrc("lib/invoiceTemplates/renderInvoiceHtml.ts");
    expect(pdfRender).toContain("totalAmount: ctx.totals.totalAmount");

    const procurement = readSrc("app/procurement/page.tsx");
    expect(procurement).toContain('dashboardTitle="Procurement"');
    expect(procurement).toContain('breadcrumbs={[{ label: "Buy Workspace" }]}');

    const logistics = readSrc("app/logistics/page.tsx");
    expect(logistics).toContain("useSession");
    expect(logistics).toContain("onSignOut");

    const payroll = readSrc("app/hr/payroll/page.tsx");
    expect(payroll).toContain('id="payroll-search"');
    expect(payroll).toContain('id="payroll-filter-month"');

    const mfg = readSrc("app/manufacturing/manufacturing/page.tsx");
    expect(mfg).toContain('id="mfg-orders-search"');
    expect(mfg).toContain("PRODUCTION_STATUS.QC_PASSED");

    const chart = readSrc("components/charts/AupulensChart.tsx");
    expect(chart).toContain('unit === "percent"');
    const explorer = readSrc("components/charts/AnalyticsExplorerChart.tsx");
    expect(explorer).toContain('allowDecimals={currencyPrefix !== ""}');
  });
});
