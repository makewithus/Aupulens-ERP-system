import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import {
  DEMO_AI_FALLBACK_MESSAGE,
  DEMO_EXTRACTED_BILL_SAMPLE,
  DEMO_SUGGESTED_PROMPTS,
  buildDemoCommandResponse,
  matchCannedDemoAiPrompt,
} from "@/lib/demo/cannedAi";
import { DEMO_TOUR_STOPS } from "@/components/demo/DemoTour";

describe("Demo canned AI & guided tour unit checks", () => {
  it("matches all 5 suggested prompts deterministically with real Kaveri figures", () => {
    expect(DEMO_SUGGESTED_PROMPTS).toHaveLength(5);

    for (const item of DEMO_SUGGESTED_PROMPTS) {
      const result = matchCannedDemoAiPrompt(item.prompt);
      expect(result.matched).toBe(true);
      expect(result.promptId).toBe(item.id);
      expect(result.message.length).toBeGreaterThan(80);
    }

    expect(matchCannedDemoAiPrompt("What needs my attention today?").message).toContain("VEN-023");
    expect(matchCannedDemoAiPrompt("Which customers are overdue and how much is at risk?").message).toContain(
      "Kalinga Mining Equipment",
    );
    expect(
      matchCannedDemoAiPrompt("Walk me through Sri Lakshmi Castings bill & GST compliance").message,
    ).toContain("33AABCC2998O1Z2");
    expect(
      matchCannedDemoAiPrompt("Summarize FY 2025–26 P&L and closing bank position").message,
    ).toContain("73,62,486.11");
    expect(
      matchCannedDemoAiPrompt("Explain the 41 unreconciled HDFC bank lines").message,
    ).toContain("HDFCN52611");
    expect(matchCannedDemoAiPrompt("Why did profit dip in October?").message).toContain(
      "46,18,177.89",
    );
    expect(matchCannedDemoAiPrompt("Explain this year's margin").message).toContain(
      "7,28,63,394.32",
    );
  });

  it("returns the exact disabled-LLM fallback message for unmatched questions", () => {
    const cmd = buildDemoCommandResponse("Write a sonnet about quantum computing");
    expect(cmd.matchedPromptId).toBeNull();
    expect(cmd.message).toBe(DEMO_AI_FALLBACK_MESSAGE);
    expect(DEMO_EXTRACTED_BILL_SAMPLE.vendorGstin).toBe("33AABCC2998O1Z2");
  });

  it("defines all 6 Finance walkthrough stops and zero live LLM SDK imports in demo modules", () => {
    expect(DEMO_TOUR_STOPS).toHaveLength(6);
    expect(DEMO_TOUR_STOPS.map((s) => s.route)).toEqual([
      "/finance",
      "/finance/demo/bill/sri-lakshmi",
      "/finance/demo/receivables",
      "/finance",
      "/finance/demo/activity",
      "/finance/demo/pnl",
    ]);

    const demoFiles = [
      "lib/demo/config.ts",
      "lib/demo/cannedAi.ts",
      "lib/demo/financeDemoQueries.ts",
      "components/demo/DemoIntro.tsx",
      "components/demo/DemoBanner.tsx",
      "components/demo/DemoTour.tsx",
      "components/demo/DemoFinanceHome.tsx",
    ];
    for (const rel of demoFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf-8");
      expect(content).not.toMatch(/@anthropic-ai\/sdk|from ["']openai["']|require\(["']openai["']\)|lib\/ai\/tenantAi|callClaude/i);
    }
  });
});
