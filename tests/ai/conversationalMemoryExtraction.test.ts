/**
 * Tests for Phase 5B Batch 5B-2: Conversational Working Memory Extraction & Persistence
 *
 * Verifies:
 * 1. Entity extraction from ReadResult across approved entity types
 * 2. Canonical entity normalization (crm_lead -> lead, etc.)
 * 3. Minimal metadata allowlisting & exclusion of sensitive data
 * 4. Deterministic ordering, deduplication, and 10-item eviction
 * 5. Safe handling of malformed, empty, and error tool results
 * 6. Work array multi-round extraction
 * 7. Tenant, user, and conversation isolation in persistence
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/lib/db", () => ({
  default: vi.fn().mockResolvedValue(undefined),
}));
import {
  APPROVED_ENTITY_TYPES,
  extractEntitiesFromReadResult,
  extractEntitiesFromWork,
  extractAllowlistedMetadata,
  extractIdentifier,
  extractDisplayName,
  extractRecordId,
  mergeRecentEntities,
  persistRecentEntities,
  captureAndPersistMemory,
} from "@/lib/ai/brain/conversationalMemory";
import ChatHistory, {
  type ConversationalEntity,
  MAX_RECENT_ENTITIES,
} from "@/models/ai/ChatHistory";
import type { ReadResult } from "@/lib/ai/brain/tools";

describe("Phase 5B: Conversational Working Memory Extraction (Batch 5B-2)", () => {
  const fixedDate = new Date("2026-11-17T12:00:00.000Z");

  describe("1. Entity Extraction from ReadResult", () => {
    it("extracts entities from sales_lookup results (quotes, invoices, sales orders)", () => {
      const readRes: ReadResult = {
        entity: "quote",
        total: 2,
        rows: [
          {
            id: "6ae0e30823d8bf8c3dcfc5c1",
            number: "QT-PREV-P1-23705",
            customer: "PREVIEW_AI_TEST_Customer_Alpha",
            customerId: "6ae0e30823d8bf8c3dcfc5a0",
            amount: 47200,
            status: "draft",
          },
          {
            id: "6ae0e30823d8bf8c3dcfc5c2",
            number: "QT-PREV-P2-27281",
            customer: "PREVIEW_AI_TEST_Customer_Beta",
            customerId: "6ae0e30823d8bf8c3dcfc5a1",
            amount: 35400,
            status: "expired",
          },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(readRes, fixedDate);
      expect(extracted).toHaveLength(2);

      expect(extracted[0]).toEqual({
        entityType: "quote",
        recordId: "6ae0e30823d8bf8c3dcfc5c1",
        identifier: "QT-PREV-P1-23705",
        displayName: "Quote QT-PREV-P1-23705 (PREVIEW_AI_TEST_Customer_Alpha)",
        position: 1,
        retrievedAt: fixedDate,
        metadata: {
          status: "draft",
          amount: 47200,
          customerName: "PREVIEW_AI_TEST_Customer_Alpha",
          customerId: "6ae0e30823d8bf8c3dcfc5a0",
        },
      });

      expect(extracted[1].identifier).toBe("QT-PREV-P2-27281");
      expect(extracted[1].position).toBe(2);
      expect(extracted[1].metadata?.status).toBe("expired");
    });

    it("normalizes CRM entity types to canonical names (crm_lead -> lead, crm_opportunity -> opportunity)", () => {
      const crmRes: ReadResult = {
        entity: "crm_lead",
        total: 1,
        rows: [
          {
            id: "6ae0568cbcbfb561bad89e92",
            name: "Alpha Corp Lead",
            company: "Alpha Corp",
            status: "New",
            score: 85,
          },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(crmRes, fixedDate);
      expect(extracted).toHaveLength(1);
      expect(extracted[0].entityType).toBe("lead");
      expect(extracted[0].displayName).toBe("Alpha Corp Lead");
      expect(extracted[0].metadata?.status).toBe("New");
    });

    it("extracts customer records from get_customer tool", () => {
      const custRes: ReadResult = {
        entity: "customer",
        total: 1,
        rows: [
          {
            id: "6a215dc202e80e4219f412c0",
            name: "Solar Innovations Ltd",
            isCompany: true,
            email: "contact@solarinnovations.com",
            phone: "+919876543210",
          },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(custRes, fixedDate);
      expect(extracted).toHaveLength(1);
      expect(extracted[0].entityType).toBe("customer");
      expect(extracted[0].recordId).toBe("6a215dc202e80e4219f412c0");
      expect(extracted[0].displayName).toBe("Solar Innovations Ltd");
      // Note: phone and email are not in metadata allowlist to protect sensitive PII
      expect(extracted[0].metadata?.phone).toBeUndefined();
      expect(extracted[0].metadata?.email).toBeUndefined();
    });

    it("extracts individual entity types from universal search results", () => {
      const searchRes: ReadResult = {
        entity: "search",
        total: 2,
        rows: [
          {
            id: "6ae0e30823d8bf8c3dcfc5c1",
            type: "quote",
            title: "QT-PREV-P1-23705 - Solar Innovations",
          },
          {
            id: "6ae0e30823d8bf8c3dcfc5c2",
            type: "customer",
            title: "Solar Innovations",
          },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(searchRes, fixedDate);
      expect(extracted).toHaveLength(2);
      expect(extracted[0].entityType).toBe("quote");
      expect(extracted[0].displayName).toBe("QT-PREV-P1-23705 - Solar Innovations");
      expect(extracted[1].entityType).toBe("customer");
      expect(extracted[1].displayName).toBe("Solar Innovations");
    });

    it("safely ignores non-entity aggregate summaries (pipeline_summary, inventory_summary)", () => {
      const summaryRes: ReadResult = {
        entity: "pipeline_summary",
        total: 1,
        rows: [
          {
            id: "pipeline_summary",
            openCount: 5,
            openValue: 250000,
          },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(summaryRes, fixedDate);
      expect(extracted).toEqual([]);
    });

    it("safely ignores unapproved entity types", () => {
      const unknownRes = {
        entity: "unregistered_external_system",
        total: 1,
        rows: [{ id: "123", name: "Unknown" }],
      };

      const extracted = extractEntitiesFromReadResult(unknownRes, fixedDate);
      expect(extracted).toEqual([]);
    });
  });

  describe("2. Metadata Allowlisting & Security", () => {
    it("extracts only allowlisted metadata and strictly drops sensitive or arbitrary fields", () => {
      const row = {
        id: "rec-1",
        status: "confirmed",
        stage: "Discovery",
        amount: 47200,
        customerName: "Acme Corp",
        customerId: "cust-1",
        supplierName: "Supplier Alpha",
        supplierId: "supp-1",
        date: "2026-11-17",
        dueDate: "2026-12-01",
        module: "sales",
        // Sensitive & arbitrary fields that MUST be excluded:
        password: "secret_password",
        authToken: "bearer_xyz",
        apiKey: "sk-12345",
        phone: "+919876543210",
        email: "admin@corp.com",
        internalMongoDump: { buffer: [1, 2, 3] },
        unreviewedNotes: "Internal private audit text",
      };

      const meta = extractAllowlistedMetadata(row);
      expect(meta).toBeDefined();
      expect(meta).toEqual({
        status: "confirmed",
        stage: "Discovery",
        amount: 47200,
        customerName: "Acme Corp",
        customerId: "cust-1",
        supplierName: "Supplier Alpha",
        supplierId: "supp-1",
        date: "2026-11-17",
        dueDate: "2026-12-01",
        module: "sales",
      });

      expect((meta as any).password).toBeUndefined();
      expect((meta as any).authToken).toBeUndefined();
      expect((meta as any).apiKey).toBeUndefined();
      expect((meta as any).phone).toBeUndefined();
      expect((meta as any).email).toBeUndefined();
      expect((meta as any).internalMongoDump).toBeUndefined();
      expect((meta as any).unreviewedNotes).toBeUndefined();
    });

    it("returns undefined metadata when row has no allowlisted fields", () => {
      const row = {
        id: "rec-1",
        rawBinary: "010101",
      };
      expect(extractAllowlistedMetadata(row)).toBeUndefined();
    });
  });

  describe("3. Deterministic Ordering, Deduplication & Eviction", () => {
    const makeEntity = (id: string, type = "customer", pos = 1): ConversationalEntity => ({
      entityType: type,
      recordId: id,
      identifier: `CODE-${id}`,
      displayName: `Entity ${id}`,
      position: pos,
      retrievedAt: new Date(),
    });

    it("preserves earlier turn entities when new entities arrive", () => {
      const turn1: ConversationalEntity[] = [
        makeEntity("cust-1", "customer", 1),
        makeEntity("cust-2", "customer", 2),
      ];

      const turn2: ConversationalEntity[] = [
        makeEntity("quote-101", "quote", 1),
        makeEntity("quote-102", "quote", 2),
      ];

      const merged = mergeRecentEntities(turn1, turn2);
      expect(merged).toHaveLength(4);
      expect(merged.map((e) => e.recordId)).toEqual(["cust-1", "cust-2", "quote-101", "quote-102"]);
      expect(merged[0].entityType).toBe("customer");
      expect(merged[2].entityType).toBe("quote");
    });

    it("deduplicates re-queried entities by updating them and moving them to the recent end", () => {
      const turn1: ConversationalEntity[] = [
        makeEntity("cust-1", "customer", 1),
        makeEntity("cust-2", "customer", 2),
      ];

      // Turn 2 re-retrieves cust-1 with an updated position and metadata
      const refreshedCust1: ConversationalEntity = {
        ...makeEntity("cust-1", "customer", 1),
        displayName: "Customer 1 Refreshed",
        metadata: { status: "active" },
      };

      const turn2: ConversationalEntity[] = [
        refreshedCust1,
        makeEntity("cust-3", "customer", 2),
      ];

      const merged = mergeRecentEntities(turn1, turn2);
      expect(merged).toHaveLength(3);
      // cust-2 was kept from turn 1, cust-1 was moved to the recent end with cust-3
      expect(merged.map((e) => e.recordId)).toEqual(["cust-2", "cust-1", "cust-3"]);
      expect(merged[1].displayName).toBe("Customer 1 Refreshed");
      expect(merged[1].metadata?.status).toBe("active");
    });

    it("strictly enforces maximum 10 entities by evicting oldest from the head", () => {
      const turn1: ConversationalEntity[] = Array.from({ length: 8 }, (_, i) =>
        makeEntity(`old-${i + 1}`, "customer", i + 1)
      );

      const turn2: ConversationalEntity[] = Array.from({ length: 5 }, (_, i) =>
        makeEntity(`new-${i + 1}`, "quote", i + 1)
      );

      // Total 8 + 5 = 13. Cap is 10.
      const merged = mergeRecentEntities(turn1, turn2);
      expect(merged).toHaveLength(MAX_RECENT_ENTITIES);
      expect(merged).toHaveLength(10);

      // Oldest 3 (old-1, old-2, old-3) evicted. Remaining: old-4..old-8, then new-1..new-5
      expect(merged[0].recordId).toBe("old-4");
      expect(merged[4].recordId).toBe("old-8");
      expect(merged[5].recordId).toBe("new-1");
      expect(merged[9].recordId).toBe("new-5");
    });
  });

  describe("4. Malformed and Unsuccessful Results Safety", () => {
    it("handles null, undefined, non-objects, and tool errors gracefully", () => {
      expect(extractEntitiesFromReadResult(null)).toEqual([]);
      expect(extractEntitiesFromReadResult(undefined)).toEqual([]);
      expect(extractEntitiesFromReadResult("string")).toEqual([]);
      expect(extractEntitiesFromReadResult({ error: "Database timeout" })).toEqual([]);
      expect(extractEntitiesFromReadResult({ entity: "customer", rows: null as any })).toEqual([]);
      expect(extractEntitiesFromReadResult({ entity: "customer", rows: [null, undefined, {}] })).toEqual([]);
    });

    it("skips rows with missing or placeholder IDs", () => {
      const res: ReadResult = {
        entity: "customer",
        total: 3,
        rows: [
          { id: "none", name: "Placeholder" },
          { id: "customer_summary", count: 10 } as any,
          { id: "valid-id-123", name: "Valid Customer" },
        ],
        truncated: false,
      };

      const extracted = extractEntitiesFromReadResult(res, fixedDate);
      expect(extracted).toHaveLength(1);
      expect(extracted[0].recordId).toBe("valid-id-123");
      expect(extracted[0].displayName).toBe("Valid Customer");
    });
  });

  describe("5. Multi-Round Work Extraction (extractEntitiesFromWork)", () => {
    it("extracts entities across multiple successful tool calls in a turn while skipping failed ones", () => {
      const work = [
        {
          tool: "sales_lookup",
          args: { entity: "customer" },
          result: {
            entity: "customer",
            total: 1,
            rows: [{ id: "cust-1", name: "Customer One" }],
            truncated: false,
          },
        },
        {
          tool: "sales_lookup",
          args: { entity: "invoice" },
          result: { error: "Permission denied" }, // failed tool call
        },
        {
          tool: "sales_lookup",
          args: { entity: "quote" },
          result: {
            entity: "quote",
            total: 1,
            rows: [{ id: "quote-1", number: "QT-001", customerName: "Customer One" }],
            truncated: false,
          },
        },
      ];

      const extracted = extractEntitiesFromWork(work, fixedDate);
      expect(extracted).toHaveLength(2);
      expect(extracted[0].entityType).toBe("customer");
      expect(extracted[0].recordId).toBe("cust-1");
      expect(extracted[1].entityType).toBe("quote");
      expect(extracted[1].recordId).toBe("quote-1");
    });
  });

  describe("6. Tenant, User, and Conversation Isolation in Persistence", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("scopes persistence strictly to scope.tenantId, scope.userId, and scope.conversationId", async () => {
      const mockFindOne = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({
            recentEntities: [{ entityType: "customer", recordId: "old-1", displayName: "Old", retrievedAt: new Date() }],
          }),
        }),
      });

      const mockUpdateOne = vi.fn().mockResolvedValue({ acknowledged: true });

      vi.spyOn(ChatHistory, "findOne").mockImplementation(mockFindOne as any);
      vi.spyOn(ChatHistory, "updateOne").mockImplementation(mockUpdateOne as any);

      const scope = {
        tenantId: "tenant-isolated-123",
        userId: "user-456",
        role: "sales",
        conversationId: "conv-unique-789",
      };

      const newEntities: ConversationalEntity[] = [
        {
          entityType: "quote",
          recordId: "quote-new-1",
          displayName: "New Quote",
          retrievedAt: new Date(),
        },
      ];

      const success = await persistRecentEntities(scope, newEntities);
      expect(success).toBe(true);

      // Verify read filter scoping
      expect(mockFindOne).toHaveBeenCalledWith({
        tenantId: "tenant-isolated-123",
        userId: "user-456",
        conversationId: "conv-unique-789",
      });

      // Verify write filter scoping
      expect(mockUpdateOne).toHaveBeenCalledWith(
        {
          tenantId: "tenant-isolated-123",
          userId: "user-456",
          conversationId: "conv-unique-789",
        },
        {
          $set: {
            recentEntities: expect.arrayContaining([
              expect.objectContaining({ recordId: "old-1" }),
              expect.objectContaining({ recordId: "quote-new-1" }),
            ]),
          },
        }
      );
    });

    it("never exposes internal MongoDB IDs in displayName", () => {
      const row = {
        id: "6ae0e30823d8bf8c3dcfc5c1",
        number: "QT-PREV-P1-23705",
      };

      const displayName = extractDisplayName(row, "quote", 1, "QT-PREV-P1-23705");
      expect(displayName).toBe("Quote QT-PREV-P1-23705");
      expect(displayName).not.toContain("6ae0e30823d8bf8c3dcfc5c1");
    });
  });
});
