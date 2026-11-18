import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";
import { buildPlan } from "@/lib/ai/brain/planner";
import { WRITE_TOOLS } from "@/lib/ai/brain/catalogue";
import * as catalogue from "@/lib/ai/brain/catalogue";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import SalesQuotation from "@/models/sales/SalesQuotation";

import { COMMAND_ACTIONS } from "@/lib/ai/commandActions";

describe("AI Brain: Multi-Flow and Single-Flow Hardening & Fix Verification", () => {
  const scope = { tenantId: "t-multiflow-fix", userId: "507f1f77bcf86cd799439001", role: "admin" };
  const convId = "conv-multiflow-fix";

  let requireToolSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    requireToolSpy = vi.spyOn(catalogue, "requireToolAccess").mockResolvedValue(undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Metadata Transparency and Dependent Descriptions", () => {
    it("create_admin_task exports id and title and formats dependent preview cleanly", () => {
      const tool = WRITE_TOOLS["create_admin_task"];
      expect(tool.exportedProperties).toEqual(["id", "title"]);
      expect(typeof tool.describeDependent).toBe("function");

      const refLabel = (val: unknown) => (val === "{{step:1}}" ? '"Website Redesign" from step 1' : undefined);
      const desc = tool.describeDependent!({ title: "Draft Specs", project: "{{step:1}}", priority: "high" }, refLabel);
      expect(desc).toBe('Create admin task "Draft Specs" linked to "Website Redesign" from step 1, priority high.');
    });

    it("create_account provides a domain-specific dependent description", () => {
      const tool = WRITE_TOOLS["create_account"];
      expect(typeof tool.describeDependent).toBe("function");

      const refLabel = (val: unknown) => (val === "{{step:1}}" ? '"Acme Corp" from step 1' : undefined);
      const desc = tool.describeDependent!({ company_name: "Acme Subsidiary", parent: "{{step:1}}", industry: "Technology" }, refLabel);
      expect(desc).toBe('Create CRM account "Acme Subsidiary" for "Acme Corp" from step 1 (Technology).');
    });

    it("create_journal_entry provides a clean dependent description without 'for undefined'", () => {
      const tool = WRITE_TOOLS["create_journal_entry"];
      expect(typeof tool.describeDependent).toBe("function");

      const refLabel = (val: unknown) => (val === "{{step:1}}" ? 'account "Operating Cash" from step 1' : undefined);
      const desc = tool.describeDependent!({
        lines: [
          { accountId: "{{step:1}}", debit: 5000, credit: 0 },
          { account: "Sales Revenue", debit: 0, credit: 5000 },
        ],
      }, refLabel);
      expect(desc).toContain('Create a DRAFT journal entry referencing account "Operating Cash" from step 1 (2 lines)');
      expect(desc).not.toContain("undefined");
    });

    it("create_project provides a clean dependent description", () => {
      const tool = WRITE_TOOLS["create_project"];
      expect(typeof tool.describeDependent).toBe("function");

      const refLabel = (val: unknown) => (val === "{{step:1}}" ? '"Enterprise Customer" from step 1' : undefined);
      const desc = tool.describeDependent!({ name: "Q1 Rollout", customer: "{{step:1}}", status: "active" }, refLabel);
      expect(desc).toBe('Create project "Q1 Rollout" linked to "Enterprise Customer" from step 1 (status: active).');
    });
  });

  describe("convert_quote_to_order Step Reference Precheck", () => {
    it("accepts quoteId with step reference during planning precheck", async () => {
      const tool = WRITE_TOOLS["convert_quote_to_order"];
      expect(typeof tool.precheck).toBe("function");

      const res = await tool.precheck!({ quoteId: "{{step:2}}" }, scope as any);
      expect(res).toBeUndefined();
    });

    it("accepts quoteNumber with step reference during planning precheck without throwing or looking up DB", async () => {
      const tool = WRITE_TOOLS["convert_quote_to_order"];
      const findSpy = vi.spyOn(SalesQuotation, "findOne");

      const res = await tool.precheck!({ quoteNumber: "{{step:2.quoteNumber}}" }, scope as any);
      expect(res).toBeUndefined();
      expect(findSpy).not.toHaveBeenCalled();
    });

    it("rejects non-step-ref unprovided quote parameter during precheck", async () => {
      const tool = WRITE_TOOLS["convert_quote_to_order"];
      const res = await tool.precheck!({}, scope as any);
      expect(res).toEqual({ ask: "Which quotation should I convert to a sales order? Please provide the quote number or ID." });
    });
  });

  describe("buildPlan Multi-Step Fallback Previews", () => {
    it("does not render 'for undefined' when a dependent step lacks targetLabel", async () => {
      vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
      vi.spyOn(AiCommandProposal, "create").mockResolvedValue({ _id: new mongoose.Types.ObjectId("507f1f77bcf86cd799439099") } as any);
      vi.spyOn(WRITE_TOOLS.create_customer, "precheck" as any).mockResolvedValue(undefined);
      vi.spyOn(WRITE_TOOLS.create_admin_task, "precheck" as any).mockResolvedValue(undefined);
      vi.spyOn(COMMAND_ACTIONS.create_customer, "buildPreview").mockResolvedValue({
        summary: 'Create customer "Test Corp"',
        preview: { customerId: "507f1f77bcf86cd799439088", name: "Test Corp" },
      });

      // Multi-step write proposal where step 2 references step 1
      const writes = [
        {
          name: "create_customer",
          args: { name: "Test Corp", is_company: true },
        },
        {
          name: "create_admin_task",
          args: { title: "Onboarding Task", description: "{{step:1}}" },
        },
      ];

      const outcome = await buildPlan(writes, scope as any, convId);
      expect(outcome.kind).toBe("plan");
      if (outcome.kind === "plan") {
        expect(outcome.message).not.toContain("for undefined");
        expect(outcome.message).toContain('Create admin task "Onboarding Task"');
      }
    });
  });
});
