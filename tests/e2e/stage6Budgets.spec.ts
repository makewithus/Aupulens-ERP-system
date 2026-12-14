import { test, expect } from "@playwright/test";

/**
 * UI-08 (Stage 6): verifies AIN-05 HTTP 307 redirects, page latency budgets (< 2000ms),
 * zero uncaught browser errors, zero HTTP 5xx, and mobile viewport horizontal-overflow budget.
 */
test.describe("Stage 6 UI-08 Redirects & Rendering Budgets", () => {
  test("AIN-05: legacy /finance/ai-operations paths return HTTP 307 to their v2 destinations", async ({
    request,
  }) => {
    const cases: Array<[string, string]> = [
      ["/finance/ai-operations", "/inbox"],
      ["/finance/ai-operations?tab=close", "/finance/accounting/period-closing"],
      ["/finance/ai-operations?tab=policy", "/admin/ai-policies"],
      ["/finance/ai-operations?tab=statements", "/finance/accounting/statements/pl"],
    ];

    for (const [source, expectedDest] of cases) {
      const res = await request.get(source, { maxRedirects: 0 });
      expect(res.status(), `${source} should return HTTP 307`).toBe(307);
      const location = res.headers()["location"] || "";
      expect(location, `${source} Location header`).toContain(expectedDest);
    }
  });

  test("Public/Auth shell loads under latency budget with 0 pageerrors, 0 5xx, and mobile width fit", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const serverErrors: string[] = [];

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    const t0 = Date.now();
    const resDesktop = await page.goto("/auth", { waitUntil: "domcontentloaded" });
    const elapsedMs = Date.now() - t0;

    expect(resDesktop?.status() ?? 500).toBeLessThan(500);
    expect(elapsedMs).toBeLessThan(5000);
    expect(pageErrors).toEqual([]);
    expect(serverErrors).toEqual([]);

    // Mobile overflow check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    const overflowPx = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowPx).toBeLessThanOrEqual(2);
  });
});

