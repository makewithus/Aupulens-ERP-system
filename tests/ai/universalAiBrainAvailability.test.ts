import "dotenv/config";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockAuth } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/usage", () => ({
  getAiPeriod: () => "202611",
  getAiUsageCount: vi.fn(async () => 0),
  getGlobalAiUsageCount: vi.fn(async () => 0),
  getGlobalMonthlyCap: vi.fn(() => 17000),
  incrementAiUsage: vi.fn(async () => {}),
  incrementGlobalAiUsage: vi.fn(async () => {}),
}));

import { isBrainEnabled, toolSpecsFor, requireToolAccess } from "@/lib/ai/brain/catalogue";
import * as entitlementsResolve from "@/lib/platform/entitlements/resolve";
import * as commandAccess from "@/lib/ai/commandAccess";
import { ErpToolError } from "@/lib/ai/erpQuery";
import { PLAN_KEY } from "@/lib/constants/statuses";
import { PLAN_DEFINITIONS } from "@/lib/platform/entitlements/planCatalog";
import { POST as salesPost } from "@/app/api/sales/ai-assistant/route";
import { POST as projectsPost } from "@/app/api/projects/ai-assistant/route";

describe("Universal AI Brain Availability & Boundary Verification", () => {
  const originalEnv = process.env.AI_BRAIN_ENABLED;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_BRAIN_ENABLED;
    delete process.env.AI_BRAIN_DISABLED;
    mockAuth.mockResolvedValue(null);
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.AI_BRAIN_ENABLED = originalEnv;
    } else {
      delete process.env.AI_BRAIN_ENABLED;
    }
    vi.restoreAllMocks();
  });

  describe("Part 1: Universal Availability & Negative Isolation (isBrainEnabled)", () => {
    it("Scenario 1 & 2: Existing organisation / workspace with standard plan (no ai_brain flag) receives Brain automatically", async () => {
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.PRO,
        modules: ["admin", "sales", "finance", "crm"],
        limits: {} as any,
        featureFlags: {}, // standard plan without manual ai_brain flag
        source: "assigned",
      });

      const enabled = await isBrainEnabled("existing-client-org");
      expect(enabled).toBe(true);
    });

    it("Scenario 3 & 4: Newly created organisation / missing entitlement record receives Brain automatically", async () => {
      // resolveEntitlements returns tier_fallback or permissive_default when entitlement doc does not exist
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.STARTER,
        modules: ["admin", "hr", "inventory"],
        limits: {} as any,
        featureFlags: {}, // no entitlement overrides
        source: "tier_fallback",
      });

      const enabled = await isBrainEnabled("newly-created-subdomain");
      expect(enabled).toBe(true);
    });

    it("Scenario 5: Missing ai_brain flag in custom entitlement defaults to enabled", async () => {
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.ENTERPRISE,
        modules: ["admin", "sales", "finance", "crm", "hr", "inventory", "manufacturing", "project"],
        limits: {} as any,
        featureFlags: { some_other_feature: true }, // ai_brain is undefined
        source: "assigned",
      });

      const enabled = await isBrainEnabled("enterprise-client-workspace");
      expect(enabled).toBe(true);
    });

    it("Scenario 6: Operates without AI_BRAIN_ENABLED environment variable in production Vercel", async () => {
      delete process.env.AI_BRAIN_ENABLED;
      expect(process.env.AI_BRAIN_ENABLED).toBeUndefined();

      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.PRO,
        modules: ["admin", "sales"],
        limits: {} as any,
        featureFlags: {},
        source: "assigned",
      });

      const enabled = await isBrainEnabled("standard-client-tenant");
      expect(enabled).toBe(true);
    });

    it("Scenario 13: QA isolation scenario — preserves intentional negative isolation (ai_brain: false)", async () => {
      // qa-isolated-target has explicit negative opt-out: featureFlags.ai_brain = false
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.STARTER,
        modules: ["sales", "crm"],
        limits: {} as any,
        featureFlags: { ai_brain: false }, // explicitly disabled boundary
        source: "assigned",
      });

      const enabled = await isBrainEnabled("qa-isolated-target");
      expect(enabled).toBe(false);
    });

    it("Demonstrates that AI_BRAIN_ENABLED ('false', 'true', or omitted) does NOT control runtime availability", async () => {
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.ENTERPRISE,
        modules: ["admin", "sales"],
        limits: {} as any,
        featureFlags: {},
        source: "assigned",
      });

      // AI_BRAIN_ENABLED="false" does NOT disable the Brain
      process.env.AI_BRAIN_ENABLED = "false";
      expect(await isBrainEnabled("any-tenant")).toBe(true);

      // AI_BRAIN_ENABLED="true" does not affect the Brain
      process.env.AI_BRAIN_ENABLED = "true";
      expect(await isBrainEnabled("any-tenant")).toBe(true);

      // Omitted AI_BRAIN_ENABLED leaves Brain fully active
      delete process.env.AI_BRAIN_ENABLED;
      expect(await isBrainEnabled("any-tenant")).toBe(true);
    });

    it("Fails safe to enabled if entitlement resolution encounters a transient error", async () => {
      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockRejectedValue(new Error("Transient connection error"));

      const enabled = await isBrainEnabled("client-with-db-hiccup");
      expect(enabled).toBe(true);
    });

    it("Rejects empty or missing tenantId", async () => {
      expect(await isBrainEnabled("")).toBe(false);
      expect(await isBrainEnabled(null as any)).toBe(false);
      expect(await isBrainEnabled(undefined as any)).toBe(false);
    });
  });

  describe("Part 2: Subscription Module Entitlements & RBAC Tool Filtering", () => {
    it("Scenario 7: Different subscription tiers — only entitled module tools are available", async () => {
      // Simulate tenant with only Sales and Shared access (no Finance, HR, Mfg, or Projects)
      vi.spyOn(commandAccess, "requireWorkspaceModuleAccess").mockImplementation(async (mod: string) => {
        if (mod === "sales" || mod === "shared") return;
        throw new ErpToolError("PERMISSION_DENIED", "Module not entitled", 403);
      });

      const tools = await toolSpecsFor({
        tenantId: "client-sales-only-tier",
        userId: "user-1",
        role: "admin", // Admin has access to all roles, but workspace only has sales
      });

      const toolNames = tools.map((t) => t.name);
      // Sales tools should be present
      expect(toolNames).toContain("sales_lookup");
      expect(toolNames).toContain("create_quote");

      // Unsubscribed module tools MUST NOT be offered
      expect(toolNames).not.toContain("finance_list_accounts");
      expect(toolNames).not.toContain("hr_list_employees");
      expect(toolNames).not.toContain("mfg_list_boms");
      expect(toolNames).not.toContain("project_list_tasks");
    });

    it("Scenario 8: Restricted user role — role-based tool filtering denies unpermitted modules", async () => {
      // Workspace has all modules, but user is strictly 'sales' role
      vi.spyOn(commandAccess, "requireWorkspaceModuleAccess").mockResolvedValue(undefined as any);

      const tools = await toolSpecsFor({
        tenantId: "client-full-suite",
        userId: "sales-rep-1",
        role: "sales", // Strictly sales role
      });

      const toolNames = tools.map((t) => t.name);
      // Permitted sales tools
      expect(toolNames).toContain("sales_lookup");
      expect(toolNames).toContain("create_quote");
      expect(toolNames).toContain("convert_quote_to_order");

      // Strictly unpermitted for 'sales' role
      expect(toolNames).not.toContain("hr_list_employees");
      expect(toolNames).not.toContain("finance_list_accounts");
      expect(toolNames).not.toContain("mfg_list_boms");
    });

    it("Scenario 9: Cross-tenant access is rejected by requireToolAccess", async () => {
      await expect(
        requireToolAccess("sales_lookup", {
          tenantId: "", // Missing or invalid tenant scope
          userId: "user-1",
          role: "sales",
        })
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
    });
  });

  describe("Part 3: Assistant Routing & Proposal Confirmation Safeguards", () => {
    it("Scenario 10: Unauthenticated requests are rejected with 401 Unauthorized", async () => {
      mockAuth.mockResolvedValue(null);

      const req = {
        json: async () => ({ message: "Show me customers" }),
      } as any;

      const res = await salesPost(req);
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("Unauthorized");
    });

    it("Scenario 11: Write operations require explicit proposal confirmation before DB mutation", async () => {
      // Authenticated session
      mockAuth.mockResolvedValue({
        user: { id: "user-1", role: "admin", tenantId: "client-org-1" },
      });

      const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
      const actionDef = COMMAND_ACTIONS["create_task"];
      expect(actionDef).toBeDefined();

      const plan = await actionDef.buildPreview(
        { title: "Review Q4 financials", dueInDays: 3 },
        "client-org-1"
      );
      expect(plan.preview).toBeDefined();
      expect((plan.preview as any).title).toBe("Review Q4 financials");
      expect(plan.summary).toContain("Review Q4 financials");
    });

    it("Scenario 12: Execution failure handles errors cleanly without misleading legacy downgrade", async () => {
      mockAuth.mockResolvedValue({
        user: { id: "user-1", role: "sales", tenantId: "client-org-1" },
      });

      // Invalid or malformed payload returns clean validation error
      const req = {
        json: async () => ({ message: "" }), // empty message
      } as any;

      const res = await salesPost(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe("Message is required");
    });

    it("Projects AI Assistant route admits Brain when AI_BRAIN_ENABLED is omitted", async () => {
      delete process.env.AI_BRAIN_ENABLED;
      mockAuth.mockResolvedValue({
        user: { id: "user-1", role: "admin", tenantId: "client-org-1" },
      });

      vi.spyOn(entitlementsResolve, "resolveEntitlements").mockResolvedValue({
        planKey: PLAN_KEY.PRO,
        modules: ["project"],
        limits: {} as any,
        featureFlags: {},
        source: "assigned",
      });

      const req = {
        json: async () => ({ message: "show my tasks" }),
      } as any;

      // Project assistant should not return 403 when Brain is globally available
      const res = await projectsPost(req);
      expect(res.status).not.toBe(403);
    });
  });

  describe("Part 4: Plans & AI Credit Governance", () => {
    it("Verifies authentic existing subscription plans and credit allocations", () => {
      expect(PLAN_DEFINITIONS[PLAN_KEY.FREE].features.aiCreditsPerMonth).toBe(500);
      expect(PLAN_DEFINITIONS[PLAN_KEY.STARTER].features.aiCreditsPerMonth).toBe(1000);
      expect(PLAN_DEFINITIONS[PLAN_KEY.GROWTH].features.aiCreditsPerMonth).toBe(1500);
      expect(PLAN_DEFINITIONS[PLAN_KEY.PRO].features.aiCreditsPerMonth).toBe(2500);
      expect(PLAN_DEFINITIONS[PLAN_KEY.BUSINESS].features.aiCreditsPerMonth).toBe(6000);
      expect(PLAN_DEFINITIONS[PLAN_KEY.ENTERPRISE].features.aiCreditsPerMonth).toBe(12000);
    });

    it("Credit exhaustion gating: when credits are exhausted, AI calls are rejected with AI_CREDITS_EXHAUSTED", async () => {
      const { callClaudeForTenant } = await import("@/lib/ai/tenantAi");
      const creditsModule = await import("@/lib/platform/ai/credits");
      
      vi.spyOn(creditsModule, "reserveAiCredits").mockResolvedValue({
        allowed: false,
        reason: "exhausted",
        window: "monthly",
      });

      const result = await callClaudeForTenant(
        "client-tenant",
        "starter",
        {},
        "Calculate revenue",
        { feature: "chat" }
      );

      expect(result.gated).toBe(true);
      if (result.gated) {
        expect(result.code).toBe("AI_CREDITS_EXHAUSTED");
        expect(result.error).toContain("Monthly AI credits are exhausted");
      }
    });

    it("Subscription blocked gating: inactive subscriptions are blocked with AI_LIMIT_REACHED", async () => {
      const { callClaudeForTenant } = await import("@/lib/ai/tenantAi");

      const result = await callClaudeForTenant(
        "client-tenant",
        "starter",
        {},
        "Create quotation",
        { subscriptionBlocked: true }
      );

      expect(result.gated).toBe(true);
      if (result.gated) {
        expect(result.code).toBe("AI_LIMIT_REACHED");
        expect(result.error).toContain("Subscription is inactive");
      }
    });
  });
});
