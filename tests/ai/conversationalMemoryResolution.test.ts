/**
 * Tests for Phase 5B Batch 5B-3: Conversational Working Memory Context Resolution & Safety
 *
 * Verifies:
 * 1. Single previous entity reference resolution
 * 2. Ordinal references (first, second, third, last) resolution & out-of-bounds safety
 * 3. Multiple entity types in conversation & type disambiguation
 * 4. Multiple result sets and ambiguity detection (Important Ambiguity Rule)
 * 5. Missing, expired, or insufficient conversational memory handling
 * 6. Deleted / stale record rejection safety
 * 7. Cross-tenant memory isolation
 * 8. Cross-user memory isolation
 * 9. Follow-up read requests (grounded lookup without write proposal)
 * 10. Follow-up write proposals (validating ID_FIELDS and building unconfirmed plan)
 * 11. Confirmation and execution safeguards (zero writes without explicit confirmation)
 * 12. Compact prompt formatting & internal ID hiding from user-visible responses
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
import {
  resolveConversationalEntity,
  formatRecentEntitiesBlock,
  loadRecentEntities,
} from "@/lib/ai/brain/conversationalMemory";

describe("Phase 5B: Conversational Working Memory Resolution (Batch 5B-3)", () => {
  const t1 = new Date("2026-11-17T10:00:00.000Z");
  const t2 = new Date("2026-11-17T10:05:00.000Z");

  const sampleCustomer: ConversationalEntity = {
    entityType: "customer",
    recordId: "65f1a2b3c4d5e6f7a8b9c001",
    identifier: "CUST-001",
    displayName: "Solar Innovations Ltd",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "active", customerName: "Solar Innovations Ltd" },
  };

  const sampleQuote1: ConversationalEntity = {
    entityType: "quote",
    recordId: "65f1a2b3c4d5e6f7a8b9c002",
    identifier: "QT-PREV-P1-23705",
    displayName: "Quote QT-PREV-P1-23705 (Customer Alpha)",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "draft", amount: 47200, customerName: "Customer Alpha" },
  };

  const sampleQuote2: ConversationalEntity = {
    entityType: "quote",
    recordId: "65f1a2b3c4d5e6f7a8b9c003",
    identifier: "QT-PREV-P2-27281",
    displayName: "Quote QT-PREV-P2-27281 (Customer Beta)",
    position: 2,
    retrievedAt: t1,
    metadata: { status: "sent", amount: 35400, customerName: "Customer Beta" },
  };

  const sampleQuote3: ConversationalEntity = {
    entityType: "quote",
    recordId: "65f1a2b3c4d5e6f7a8b9c004",
    identifier: "QT-PREV-P3-99999",
    displayName: "Quote QT-PREV-P3-99999 (Customer Gamma)",
    position: 3,
    retrievedAt: t1,
    metadata: { status: "draft", amount: 12000, customerName: "Customer Gamma" },
  };

  const sampleInvoice: ConversationalEntity = {
    entityType: "invoice",
    recordId: "65f1a2b3c4d5e6f7a8b9c005",
    identifier: "INV-2026-001",
    displayName: "Invoice INV-2026-001",
    position: 1,
    retrievedAt: t1,
    metadata: { status: "overdue", amount: 118000 },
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
          settings: { enabledModules: ["sales", "crm", "finance", "projects", "inventory"] },
        }),
      }),
      lean: vi.fn().mockResolvedValue({
        tier: "enterprise",
        isActive: true,
        subscriptionStatus: "active",
        settings: { enabledModules: ["sales", "crm", "finance", "projects", "inventory"] },
      }),
    } as any);
    vi.spyOn(OrganizationEntitlement, "exists").mockResolvedValue(null as any);
    vi.spyOn(OrganizationEntitlement, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as any);
  });

  describe("1. Single Previous Entity Reference", () => {
    it("resolves singular demonstrative 'that customer' when memory contains exactly one customer", () => {
      const res = resolveConversationalEntity("What is that customer's address?", [sampleCustomer]);
      expect(res.status).toBe("resolved");
      expect(res.entity?.recordId).toBe("65f1a2b3c4d5e6f7a8b9c001");
      expect(res.entity?.displayName).toBe("Solar Innovations Ltd");
    });

    it("resolves 'the quote' when memory contains exactly one quote", () => {
      const res = resolveConversationalEntity("Convert the quote into a sales order", [sampleQuote1]);
      expect(res.status).toBe("resolved");
      expect(res.entity?.identifier).toBe("QT-PREV-P1-23705");
    });
  });

  describe("2. First / Second / Last Ordinal Resolution", () => {
    const quoteList = [sampleQuote1, sampleQuote2, sampleQuote3];

    it("resolves 'the first quotation' to position 1", () => {
      const res = resolveConversationalEntity("Convert the first quotation to an order", quoteList);
      expect(res.status).toBe("resolved");
      expect(res.entity?.position).toBe(1);
      expect(res.entity?.identifier).toBe("QT-PREV-P1-23705");
    });

    it("resolves 'the second quotation' to position 2", () => {
      const res = resolveConversationalEntity("What about the second quotation?", quoteList);
      expect(res.status).toBe("resolved");
      expect(res.entity?.position).toBe(2);
      expect(res.entity?.identifier).toBe("QT-PREV-P2-27281");
    });

    it("resolves 'the last quotation' to the final entity", () => {
      const res = resolveConversationalEntity("What is the status of the last quotation?", quoteList);
      expect(res.status).toBe("resolved");
      expect(res.entity?.position).toBe(3);
      expect(res.entity?.identifier).toBe("QT-PREV-P3-99999");
    });

    it("returns 'out_of_bounds' when requested ordinal exceeds available records", () => {
      const res = resolveConversationalEntity("Show me the fourth quotation", quoteList);
      expect(res.status).toBe("out_of_bounds");
      expect(res.message).toContain("Only 3 quote(s) were retrieved");
    });

    it("resolves higher ordinals (e.g. 'the sixth quotation', 'the 10th quotation') up to 10", () => {
      const tenQuotes = Array.from({ length: 10 }, (_, i) => ({
        ...sampleQuote1,
        recordId: `quote-id-${i + 1}`,
        identifier: `QT-NUM-${i + 1}`,
        position: i + 1,
      }));
      const res6 = resolveConversationalEntity("What about the sixth quotation?", tenQuotes);
      expect(res6.status).toBe("resolved");
      expect(res6.entity?.position).toBe(6);
      expect(res6.entity?.identifier).toBe("QT-NUM-6");

      const res10 = resolveConversationalEntity("Convert the 10th quotation to an order", tenQuotes);
      expect(res10.status).toBe("resolved");
      expect(res10.entity?.position).toBe(10);
      expect(res10.entity?.identifier).toBe("QT-NUM-10");
    });
  });

  describe("3. Multiple Entity Types in Conversation", () => {
    const multiType = [sampleCustomer, sampleQuote1, sampleInvoice];

    it("resolves entity-specific reference without ambiguity across different types", () => {
      const res = resolveConversationalEntity("Convert the quotation into a sales order", multiType);
      expect(res.status).toBe("resolved");
      expect(res.entity?.entityType).toBe("quote");
      expect(res.entity?.identifier).toBe("QT-PREV-P1-23705");
    });

    it("flags generic ordinal reference ('the first one') as ambiguous when multiple entity types have position 1", () => {
      const res = resolveConversationalEntity("Create a task for the first one", multiType);
      expect(res.status).toBe("ambiguous");
      expect(res.message).toMatch(/customer.*quote.*invoice/i);
    });
  });

  describe("4. Multiple Result Sets & Ambiguity Rule", () => {
    it("flags 'the first customer' as ambiguous when multiple queries returned position 1 customers", () => {
      const secondBatchCustomer: ConversationalEntity = {
        entityType: "customer",
        recordId: "65f1a2b3c4d5e6f7a8b9c009",
        identifier: "CUST-002",
        displayName: "Apex Power Grid",
        position: 1, // Also position 1 from a subsequent query
        retrievedAt: t2,
        metadata: { status: "active" },
      };

      const resultSets = [sampleCustomer, secondBatchCustomer];
      const res = resolveConversationalEntity("Create a follow-up task for the first customer", resultSets);

      expect(res.status).toBe("ambiguous");
      expect(res.candidates).toHaveLength(2);
      expect(res.message).toContain("More than one customer matches position 1");
      expect(res.message).toContain("Solar Innovations Ltd");
      expect(res.message).toContain("Apex Power Grid");
    });

    it("flags demonstrative 'that quote' as ambiguous when multiple quotes exist without distinction", () => {
      const multipleQuotes = [sampleQuote1, sampleQuote2];
      const res = resolveConversationalEntity("Convert that quote into a sales order", multipleQuotes);

      expect(res.status).toBe("ambiguous");
      expect(res.message).toContain("multiple recent quote records");
      expect(res.message).toContain("QT-PREV-P1-23705");
      expect(res.message).toContain("QT-PREV-P2-27281");
    });

    it("unambiguously resolves 'the previous quotation' to the latest quote even if multiple exist", () => {
      const multipleQuotes = [sampleQuote1, sampleQuote2];
      const res = resolveConversationalEntity("Convert the previous quotation to a sales order", multipleQuotes);

      expect(res.status).toBe("resolved");
      expect(res.entity?.identifier).toBe("QT-PREV-P2-27281"); // The most recently retrieved quote
    });

    it("resolves direct document code reference (e.g. 'QT-PREV-P1-23705') without ambiguity", () => {
      const multipleQuotes = [sampleQuote1, sampleQuote2];
      const res = resolveConversationalEntity("Convert quote QT-PREV-P1-23705 to an order", multipleQuotes);

      expect(res.status).toBe("resolved");
      expect(res.entity?.identifier).toBe("QT-PREV-P1-23705");
    });
  });

  describe("5. Missing or Expired Memory", () => {
    it("returns 'not_found' when conversational memory is empty", () => {
      const res = resolveConversationalEntity("Convert the previous quotation", []);
      expect(res.status).toBe("not_found");
      expect(res.message).toContain("No recent");
    });

    it("returns 'not_found' when memory has entities of other types but none of the requested type", () => {
      const res = resolveConversationalEntity("What is the status of that invoice?", [sampleCustomer, sampleQuote1]);
      expect(res.status).toBe("not_found");
      expect(res.message).toContain("No recent invoice was found");
    });
  });

  describe("6. Context Block Formatting & ID Safety", () => {
    it("formats a compact, token-efficient context block for system prompt injection", () => {
      const block = formatRecentEntitiesBlock([sampleCustomer, sampleQuote1]);

      expect(block).toContain("RECENT ERP RECORDS IN THIS CONVERSATION");
      expect(block).toContain("Solar Innovations Ltd");
      expect(block).toContain("CUST-001");
      expect(block).toContain("id: 65f1a2b3c4d5e6f7a8b9c001");
      expect(block).toContain("QT-PREV-P1-23705");
      expect(block).toContain("amount: 47200");
    });

    it("includes explicit guard instructions that raw IDs must never appear in user messages", () => {
      const block = formatRecentEntitiesBlock([sampleQuote1]);
      expect(block).toContain("NEVER show raw database IDs in your user-visible responses");
    });

    it("returns empty string when entities array is empty or undefined", () => {
      expect(formatRecentEntitiesBlock([])).toBe("");
      expect(formatRecentEntitiesBlock(undefined as any)).toBe("");
    });
  });

  describe("7. Tenant and User Isolation in loadRecentEntities", () => {
    it("queries ChatHistory strictly scoped to tenantId, userId, and conversationId", async () => {
      const mockFindOne = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({
            recentEntities: [sampleCustomer],
          }),
        }),
      });

      vi.spyOn(ChatHistory, "findOne").mockImplementation(mockFindOne as any);

      const scope = {
        tenantId: "tenant-alpha",
        userId: "user-alpha-1",
        role: "admin",
        conversationId: "conv-101",
      };

      const loaded = await loadRecentEntities(scope);

      expect(mockFindOne).toHaveBeenCalledWith({
        tenantId: "tenant-alpha",
        userId: "user-alpha-1",
        conversationId: "conv-101",
      });
      expect(loaded).toHaveLength(1);
      expect(loaded[0].identifier).toBe("CUST-001");
    });

    it("enforces cross-user isolation: user B cannot read user A's conversational entities", async () => {
      const mockFindOne = vi.fn().mockImplementation((filter) => {
        // Only user-alpha-1 has records
        if (filter.userId === "user-alpha-1") {
          return {
            select: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue({ recentEntities: [sampleCustomer] }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue(null),
          }),
        };
      });

      vi.spyOn(ChatHistory, "findOne").mockImplementation(mockFindOne as any);

      // User 2 tries to read conversation
      const user2Scope = {
        tenantId: "tenant-alpha",
        userId: "user-alpha-2",
        role: "admin",
        conversationId: "conv-101",
      };

      const loaded = await loadRecentEntities(user2Scope);
      expect(loaded).toEqual([]);
      expect(mockFindOne).toHaveBeenCalledWith({
        tenantId: "tenant-alpha",
        userId: "user-alpha-2",
        conversationId: "conv-101",
      });
    });

    it("refuses to load across tenants or when scope lacks required identifiers", async () => {
      const emptyScope = { tenantId: "", userId: "user-1", role: "admin" } as any;
      const res = await loadRecentEntities(emptyScope);
      expect(res).toEqual([]);
    });
  });

  describe("8. Planner Context Injection & Safety (planRequest)", () => {
    it("injects RECENT ERP RECORDS block into system prompt during follow-up read lookups", async () => {
      const { planRequest } = await import("@/lib/ai/brain/planner");

      h.callModel.mockResolvedValueOnce({
        text: "Quote QT-PREV-P1-23705 is in draft status with total ₹47,200.",
        toolCalls: [],
      });

      const scope = {
        tenantId: "tenant-alpha",
        userId: "user-1",
        role: "admin",
      };

      const outcome = await planRequest({
        text: "What is the status of that quote?",
        history: [],
        scope,
        conversationId: "conv-follow-up-1",
        recentEntities: [sampleQuote1],
      });

      expect(h.callModel).toHaveBeenCalledTimes(1);
      const callOptions = h.callModel.mock.calls[0][4];
      expect(callOptions.systemPrompt).toContain("RECENT ERP RECORDS IN THIS CONVERSATION");
      expect(callOptions.systemPrompt).toContain("QT-PREV-P1-23705");
      expect(callOptions.systemPrompt).toContain("Customer Alpha");

      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("QT-PREV-P1-23705");
      expect(outcome.recentEntities).toEqual([sampleQuote1]);
    });

    it("safely rejects deleted or stale records referenced by follow-up write tools", async () => {
      const { planRequest } = await import("@/lib/ai/brain/planner");
      const SalesQuotation = (await import("@/models/sales/SalesQuotation")).default;

      // Model attempts to convert a quote using an ID from stale memory
      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [
            {
              name: "convert_quote_to_order",
              args: { quoteId: "65f1a2b3c4d5e6f7a8b9c002" },
            },
          ],
        })
        .mockResolvedValueOnce({
          text: "I will convert the quotation.",
          toolCalls: [],
        });

      // The record was deleted in MongoDB: exists returns null
      vi.spyOn(SalesQuotation, "exists").mockResolvedValue(null as any);

      const scope = {
        tenantId: "tenant-alpha",
        userId: "user-1",
        role: "admin",
      };

      const outcome = await planRequest({
        text: "Convert that quote to a sales order",
        history: [],
        scope,
        conversationId: "conv-follow-up-2",
        recentEntities: [sampleQuote1],
      });

      // The planner must safely catch missing record and refuse without proposing or writing
      expect(outcome.kind).toBe("reply");
      expect(outcome.message).toContain("I couldn't find that quote in your workspace. Which one did you mean?");
    });

    it("builds a proposed unconfirmed plan for valid follow-up write requests (zero blind writes)", async () => {
      const { planRequest } = await import("@/lib/ai/brain/planner");
      const SalesQuotation = (await import("@/models/sales/SalesQuotation")).default;
      const Customer = (await import("@/models/sales/Customer")).default;
      const SaleOrder = (await import("@/models/sales/SaleOrder")).default;
      const AiCommandProposal = (await import("@/models/ai/AiCommandProposal")).default;

      vi.spyOn(SaleOrder, "findOne").mockReturnValue({
        lean: vi.fn().mockResolvedValue(null),
      } as any);

      h.callModel
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [
            {
              name: "convert_quote_to_order",
              args: {
                quoteId: "65f1a2b3c4d5e6f7a8b9c002",
                quoteNumber: "QT-PREV-P1-23705",
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          text: "I will convert Quote QT-PREV-P1-23705 into a sales order.",
          toolCalls: [],
        });

      // Database existence and quote lookup pass
      vi.spyOn(SalesQuotation, "exists").mockResolvedValue({ _id: "65f1a2b3c4d5e6f7a8b9c002" } as any);
      vi.spyOn(SalesQuotation, "findOne").mockReturnValue({
        _id: "65f1a2b3c4d5e6f7a8b9c002",
        quoteNumber: "QT-PREV-P1-23705",
        status: "draft",
        totalAmount: 47200,
        customerId: "65f1a2b3c4d5e6f7a8b9c001",
        expiryDate: new Date(Date.now() + 86400000), // unexpired
        lineItems: [{ name: "Item 1", qty: 1, unitPrice: 40000 }],
        lean: vi.fn().mockResolvedValue({
          _id: "65f1a2b3c4d5e6f7a8b9c002",
          quoteNumber: "QT-PREV-P1-23705",
          status: "draft",
          totalAmount: 47200,
          customerId: "65f1a2b3c4d5e6f7a8b9c001",
          expiryDate: new Date(Date.now() + 86400000),
          lineItems: [{ name: "Item 1", qty: 1, unitPrice: 40000 }],
        }),
      } as any);

      vi.spyOn(Customer, "findOne").mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({
            header: { displayName: "Customer Alpha" },
          }),
        }),
        lean: vi.fn().mockResolvedValue({
          header: { displayName: "Customer Alpha" },
        }),
      } as any);

      vi.spyOn(AiCommandProposal, "updateMany").mockResolvedValue({} as any);
      vi.spyOn(AiCommandProposal, "create").mockResolvedValue({
        _id: new mongoose.Types.ObjectId("65f1a2b3c4d5e6f7a8b9c099"),
      } as any);

      const scope = {
        tenantId: "tenant-alpha",
        userId: "user-1",
        role: "admin",
      };

      const outcome = await planRequest({
        text: "Convert the previous quotation to a sales order",
        history: [],
        scope,
        conversationId: "conv-follow-up-3",
        recentEntities: [sampleQuote1],
      });

      expect(outcome.kind).toBe("plan");
      if (outcome.kind === "plan") {
        expect(outcome.proposalId).toBe("65f1a2b3c4d5e6f7a8b9c099");
        expect(outcome.message).toContain("Nothing has been changed yet. Confirm to run this step, or cancel.");
        expect(outcome.actions).toEqual([
          { label: "Confirm plan", value: "confirm plan" },
          { label: "Cancel", value: "cancel plan" },
        ]);
      }
    });
  });
});
