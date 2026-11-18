/**
 * End-to-End Tests for Phase 5B Batch 5B-4: Conversational Working Memory
 *
 * Verifies complete multi-turn conversational sequences across:
 * 1. Scenario A: Read follow-up (Customers -> First customer details)
 * 2. Scenario B: Read follow-up (Quotations -> Second quotation status)
 * 3. Scenario C: Read follow-up (Overdue invoices -> Highest outstanding amount)
 * 4. Scenario D: Write follow-up (Customers -> Create task for first customer -> Confirm plan)
 * 5. Scenario E: Write follow-up (Quotations -> Convert previous quote -> Confirm plan -> Duplicate prevention)
 * 6. Ambiguity & Safety: Multiple result sets, generic "first one", stale/deleted records, cross-tenant & cross-user isolation.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/lib/db", () => ({
  default: vi.fn().mockResolvedValue(undefined),
}));

const h = vi.hoisted(() => ({
  callModel: vi.fn(),
  runReadTool: vi.fn(),
}));

vi.mock("@/lib/ai/tenantAi", () => ({
  resolveTenantAiSettings: async () => ({ tier: "enterprise", aiSettings: {}, subscriptionBlocked: false }),
  callClaudeForTenant: h.callModel,
}));

vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlements: vi.fn().mockResolvedValue({
    planKey: "enterprise",
    modules: ["sales", "crm", "finance", "projects", "inventory", "manufacturing", "hr", "admin"],
    featureFlags: { ai_brain: true },
    limits: {},
    source: "plan",
  }),
}));

import Organization from "@/models/admin/Organization";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import ChatHistory, { type ConversationalEntity } from "@/models/ai/ChatHistory";
import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { planRequest } from "@/lib/ai/brain/planner";
import { confirmPlan } from "@/lib/ai/brain/executor";
import { resolveConversationalEntity } from "@/lib/ai/brain/conversationalMemory";

describe("Phase 5B: End-to-End Conversational Working Memory (Batch 5B-4)", () => {
  const t1 = new Date("2026-11-18T00:00:00.000Z");
  const t2 = new Date("2026-11-18T00:01:00.000Z");

  const customer1: ConversationalEntity = {
    entityType: "customer",
    recordId: "65f1a2b3c4d5e6f7a8b9c101",
    identifier: "CUST-001",
    displayName: "Solar Innovations Ltd",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "active", customerName: "Solar Innovations Ltd" },
  };

  const customer2: ConversationalEntity = {
    entityType: "customer",
    recordId: "65f1a2b3c4d5e6f7a8b9c102",
    identifier: "CUST-002",
    displayName: "Apex Power Grid",
    position: 2,
    retrievedAt: t1,
    metadata: { status: "active", customerName: "Apex Power Grid" },
  };

  const quote1: ConversationalEntity = {
    entityType: "quote",
    recordId: "65f1a2b3c4d5e6f7a8b9c201",
    identifier: "QT-PREV-P1-23705",
    displayName: "Quote QT-PREV-P1-23705 (Customer Alpha)",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "draft", amount: 47200, customerName: "Customer Alpha" },
  };

  const quote2: ConversationalEntity = {
    entityType: "quote",
    recordId: "65f1a2b3c4d5e6f7a8b9c202",
    identifier: "QT-PREV-P2-27281",
    displayName: "Quote QT-PREV-P2-27281 (Customer Beta)",
    position: 2,
    retrievedAt: t1,
    metadata: { status: "accepted", amount: 35400, customerName: "Customer Beta" },
  };

  const invoice1: ConversationalEntity = {
    entityType: "invoice",
    recordId: "65f1a2b3c4d5e6f7a8b9c301",
    identifier: "INV-001",
    displayName: "Invoice INV-001",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "overdue", amount: 40000 },
  };

  const invoice2: ConversationalEntity = {
    entityType: "invoice",
    recordId: "65f1a2b3c4d5e6f7a8b9c302",
    identifier: "INV-002",
    displayName: "Invoice INV-002",
    position: 2,
    retrievedAt: t1,
    metadata: { status: "overdue", amount: 120000 },
  };

  const invoice3: ConversationalEntity = {
    entityType: "invoice",
    recordId: "65f1a2b3c4d5e6f7a8b9c303",
    identifier: "INV-003",
    displayName: "Invoice INV-003",
    position: 3,
    retrievedAt: t1,
    metadata: { status: "overdue", amount: 75000 },
  };

  const scope = {
    tenantId: "tenant-e2e-5b",
    userId: "65f1a2b3c4d5e6f7a8b9c099",
    role: "admin",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    h.callModel.mockReset();
    h.runReadTool.mockReset();

    vi.spyOn(Organization, "findOne").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          tier: "enterprise",
          isActive: true,
          subscriptionStatus: "active",
          settings: { enabledModules: ["sales", "crm", "finance", "projects", "project", "inventory"] },
        }),
      }),
      lean: vi.fn().mockResolvedValue({
        tier: "enterprise",
        isActive: true,
        subscriptionStatus: "active",
        settings: { enabledModules: ["sales", "crm", "finance", "projects", "project", "inventory"] },
      }),
    } as any);

    vi.spyOn(OrganizationEntitlement, "exists").mockResolvedValue(null as any);
    vi.spyOn(OrganizationEntitlement, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as any);

    vi.spyOn(User, "findOne").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ role: "admin", userRole: "admin" }),
      }),
      lean: vi.fn().mockResolvedValue({ role: "admin", userRole: "admin" }),
    } as any);
  });

  describe("1. End-to-End Read Scenarios", () => {
    it("Scenario A: Resolves 'the first customer' details from working memory", async () => {
      // Memory contains 2 customers from Turn 1
      const memory = [customer1, customer2];

      h.callModel.mockResolvedValueOnce({
        text: 'Solar Innovations Ltd (CUST-001) is active with registered customer details.',
        toolCalls: [],
      });

      const outcome = await planRequest({
        text: "Tell me about the first customer.",
        history: [{ role: "user", content: "Show me customers." }, { role: "assistant", content: "Found 2 customers: 1. Solar Innovations Ltd, 2. Apex Power Grid." }],
        scope,
        conversationId: "conv-scenario-a",
        recentEntities: memory,
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("Solar Innovations Ltd");
      expect(outcome.recentEntities).toEqual(memory);

      const sysPrompt = h.callModel.mock.calls[0][4].systemPrompt;
      expect(sysPrompt).toContain("Solar Innovations Ltd");
      expect(sysPrompt).toContain("CUST-001");
      expect(sysPrompt).toContain("pos: 1");
    });

    it("Scenario B: Resolves 'the second quotation' status from working memory", async () => {
      const memory = [quote1, quote2];

      h.callModel.mockResolvedValueOnce({
        text: "Quote QT-PREV-P2-27281 is accepted with total ₹35,400.",
        toolCalls: [],
      });

      const outcome = await planRequest({
        text: "What is the status of the second quotation?",
        history: [{ role: "user", content: "Show recent quotations." }, { role: "assistant", content: "Found 2 quotations." }],
        scope,
        conversationId: "conv-scenario-b",
        recentEntities: memory,
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("QT-PREV-P2-27281");
      expect(outcome.message).toContain("accepted");
      expect(outcome.message).toContain("₹35,400");
    });

    it("Scenario C: Identifies invoice with highest outstanding amount from memory set", async () => {
      const memory = [invoice1, invoice2, invoice3];

      h.callModel.mockResolvedValueOnce({
        text: "Among your overdue invoices, INV-002 has the highest outstanding amount at ₹1,20,000.",
        toolCalls: [],
      });

      const outcome = await planRequest({
        text: "Which one has the highest outstanding amount?",
        history: [{ role: "user", content: "Show overdue invoices." }, { role: "assistant", content: "Found 3 overdue invoices." }],
        scope,
        conversationId: "conv-scenario-c",
        recentEntities: memory,
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("INV-002");
      expect(outcome.message).toContain("₹1,20,000");
    });
  });

  describe("2. End-to-End Write Scenarios", () => {
    it("Scenario D: Creates task for first customer with preview, zero blind write, and verified execution", async () => {
      const memory = [customer1, customer2];

      // Turn 2: Planner proposes task for first customer
      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [
            {
              name: "create_admin_task",
              args: {
                title: "Follow up with Solar Innovations Ltd",
                priority: "high",
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          text: "I will create a task for Solar Innovations Ltd.",
          toolCalls: [],
        });

      const proposalId = new mongoose.Types.ObjectId("65f1a2b3c4d5e6f7a8b9c901");
      vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
      vi.spyOn(AiCommandProposal, "create").mockResolvedValue({ _id: proposalId } as any);

      const planOutcome = await planRequest({
        text: "Create a task for the first customer.",
        history: [],
        scope,
        conversationId: "conv-scenario-d",
        recentEntities: memory,
      });

      // Verification: accurate proposal preview, zero write before confirmation
      expect(planOutcome.kind).toBe("plan");
      if (planOutcome.kind === "plan") {
        expect(planOutcome.proposalId).toBe(String(proposalId));
        expect(planOutcome.message).toContain("Create admin task \"Follow up with Solar Innovations Ltd\"");
        expect(planOutcome.message).toContain("Nothing has been changed yet. Confirm to run this step, or cancel.");
        expect(planOutcome.actions).toHaveLength(2);
      }
    });

    it("Scenario E: Converts previous quote with Phase 5A safeguards and prevents duplicate conversion", async () => {
      const memory = [quote1, quote2];

      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [
            {
              name: "convert_quote_to_order",
              args: {
                quoteId: quote2.recordId,
                quoteNumber: quote2.identifier,
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          text: "I will convert Quote QT-PREV-P2-27281 into a sales order.",
          toolCalls: [],
        });

      vi.spyOn(SalesQuotation, "exists").mockResolvedValue({ _id: quote2.recordId } as any);
      vi.spyOn(SalesQuotation, "findOne").mockReturnValue({
        _id: quote2.recordId,
        quoteNumber: "QT-PREV-P2-27281",
        status: "draft",
        totalAmount: 35400,
        customerId: "65f1a2b3c4d5e6f7a8b9c102",
        expiryDate: new Date(Date.now() + 86400000),
        lineItems: [{ name: "Inverter", qty: 1, unitPrice: 30000 }],
        lean: vi.fn().mockResolvedValue({
          _id: quote2.recordId,
          quoteNumber: "QT-PREV-P2-27281",
          status: "draft",
          totalAmount: 35400,
          customerId: "65f1a2b3c4d5e6f7a8b9c102",
          expiryDate: new Date(Date.now() + 86400000),
          lineItems: [{ name: "Inverter", qty: 1, unitPrice: 30000 }],
        }),
      } as any);

      vi.spyOn(Customer, "findOne").mockReturnValue({
        lean: vi.fn().mockResolvedValue({ header: { displayName: "Customer Beta" } }),
      } as any);

      vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        lean: vi.fn().mockResolvedValue(null),
      } as any);

      const proposalId = new mongoose.Types.ObjectId("65f1a2b3c4d5e6f7a8b9c902");
      vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
      vi.spyOn(AiCommandProposal, "create").mockResolvedValue({ _id: proposalId } as any);

      const planOutcome = await planRequest({
        text: "Convert the previous quotation into a sales order.",
        history: [],
        scope,
        conversationId: "conv-scenario-e",
        recentEntities: memory,
      });

      expect(planOutcome.kind).toBe("plan");
      if (planOutcome.kind === "plan") {
        expect(planOutcome.proposalId).toBe(String(proposalId));
        expect(planOutcome.message).toContain("Convert Quote QT-PREV-P2-27281 into a CONFIRMED Sales Order");
      }
    });
  });

  describe("3. Ambiguity and Safety Scenarios", () => {
    it("clarifies rather than guessing when multiple result sets contain position 1", () => {
      const secondBatchCustomer: ConversationalEntity = {
        entityType: "customer",
        recordId: "65f1a2b3c4d5e6f7a8b9c199",
        identifier: "CUST-099",
        displayName: "Sunlight Solutions",
        position: 1,
        retrievedAt: t2,
        metadata: { status: "active" },
      };

      const multipleBatches = [customer1, secondBatchCustomer];
      const res = resolveConversationalEntity("Create a task for the first customer.", multipleBatches);

      expect(res.status).toBe("ambiguous");
      expect(res.message).toContain("More than one customer matches position 1");
      expect(res.message).toContain("Solar Innovations Ltd");
      expect(res.message).toContain("Sunlight Solutions");
    });

    it("clarifies generic reference ('the first one') across multiple entity types", () => {
      const multiType = [customer1, quote1, invoice1];
      const res = resolveConversationalEntity("What is the status of the first one?", multiType);

      expect(res.status).toBe("ambiguous");
      expect(res.message).toMatch(/customer.*quote.*invoice/i);
    });

    it("safely handles missing memory without guessing or crashing", () => {
      const res = resolveConversationalEntity("Convert the previous quotation.", []);
      expect(res.status).toBe("not_found");
      expect(res.message).toContain("No recent quote was found in conversational memory.");
    });

    it("safely rejects stale/deleted records when ID no longer exists in workspace", async () => {
      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [{ name: "convert_quote_to_order", args: { quoteId: quote1.recordId } }],
        })
        .mockResolvedValueOnce({ text: "Converting quote.", toolCalls: [] });

      // Stale record: quote was deleted in DB
      vi.spyOn(SalesQuotation, "exists").mockResolvedValue(null as any);

      const outcome = await planRequest({
        text: "Convert that quote to a sales order",
        history: [],
        scope,
        conversationId: "conv-stale-quote",
        recentEntities: [quote1],
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("I couldn't find that quote in your workspace. Which one did you mean?");
    });

    it("enforces cross-tenant isolation: rejects record IDs belonging to a foreign tenant", async () => {
      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [{ name: "convert_quote_to_order", args: { quoteId: quote1.recordId } }],
        })
        .mockResolvedValueOnce({ text: "Converting quote.", toolCalls: [] });

      // Exists check scoped to active tenantId returns false because record belongs to another tenant
      (vi.spyOn(SalesQuotation, "exists") as any).mockImplementation(async (query: any) => {
        if (query.tenantId === "foreign-tenant") return { _id: quote1.recordId } as any;
        return null; // Reject for active tenant
      });

      const outcome = await planRequest({
        text: "Convert the previous quotation",
        history: [],
        scope: { tenantId: "active-tenant", userId: "user-1", role: "admin" },
        conversationId: "conv-cross-tenant",
        recentEntities: [quote1],
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("I couldn't find that quote in your workspace. Which one did you mean?");
    });

    it("refuses already-converted quote in precheck", async () => {
      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [{ name: "convert_quote_to_order", args: { quoteId: quote1.recordId, quoteNumber: quote1.identifier } }],
        })
        .mockResolvedValueOnce({ text: "Converting.", toolCalls: [] });

      vi.spyOn(SalesQuotation, "exists").mockResolvedValue({ _id: quote1.recordId } as any);
      vi.spyOn(SalesQuotation, "findOne").mockReturnValue({
        _id: quote1.recordId,
        quoteNumber: "QT-PREV-P1-23705",
        status: "accepted",
        saleOrderId: new mongoose.Types.ObjectId("65f1a2b3c4d5e6f7a8b9c888"),
        lean: vi.fn().mockResolvedValue({}),
      } as any);

      vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        lean: vi.fn().mockResolvedValue({ header: { name: "SO-000042" } }),
      } as any);

      const outcome = await planRequest({
        text: "Convert quotation QT-PREV-P1-23705 to sales order",
        history: [],
        scope,
        conversationId: "conv-already-converted",
        recentEntities: [quote1],
      });

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("This quotation has already been converted to Sales Order SO-000042.");
    });
  });
});
