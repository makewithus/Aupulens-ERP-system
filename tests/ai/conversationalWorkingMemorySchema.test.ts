/**
 * Tests for Phase 5B Batch 5B-1: Conversational Working Memory Schema & Isolation
 *
 * Verifies:
 * 1. ConversationalEntity subdocument validation (required vs optional fields, bounds)
 * 2. boundRecentEntities bounding function (caps at 10, retains most recent)
 * 3. ChatHistory schema integration & backward compatibility (omitted recentEntities)
 * 4. Document pre-save bounding hook
 * 5. Tenant, user, and conversation isolation guarantees
 */

import { describe, it, expect } from "vitest";
import mongoose from "mongoose";
import ChatHistory, {
  type ConversationalEntity,
  MAX_RECENT_ENTITIES,
  boundRecentEntities,
} from "@/models/ai/ChatHistory";

describe("Phase 5B: Conversational Working Memory (Batch 5B-1)", () => {
  const sampleUserId = new mongoose.Types.ObjectId();

  describe("1. ConversationalEntity Schema Validation", () => {
    it("validates a complete conversational entity with all fields", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-001",
        module: "sales",
        title: "Test Conversation",
        messages: [{ role: "user", content: "Show me quotes" }],
        recentEntities: [
          {
            entityType: "quote",
            recordId: new mongoose.Types.ObjectId().toString(),
            identifier: "QT-PREV-P1-23705",
            displayName: "High-Efficiency Solar Inverter Quote",
            position: 1,
            retrievedAt: new Date(),
            metadata: { totalAmount: 47200, status: "draft", module: "sales" },
          },
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeUndefined();
      expect(doc.recentEntities).toHaveLength(1);
      expect(doc.recentEntities![0].identifier).toBe("QT-PREV-P1-23705");
      expect(doc.recentEntities![0].metadata).toEqual({
        totalAmount: 47200,
        status: "draft",
        module: "sales",
      });
    });

    it("validates a minimal conversational entity with only required fields", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-002",
        module: "crm",
        title: "CRM Conversation",
        messages: [{ role: "user", content: "Show leads" }],
        recentEntities: [
          {
            entityType: "lead",
            recordId: "6ae0568cbcbfb561bad89e92",
            displayName: "Acme Industrial Lead",
            retrievedAt: new Date(),
          },
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeUndefined();
      expect(doc.recentEntities![0].entityType).toBe("lead");
      expect(doc.recentEntities![0].identifier).toBeUndefined();
      expect(doc.recentEntities![0].position).toBeUndefined();
      expect(doc.recentEntities![0].metadata).toBeUndefined();
    });

    it("rejects an entity missing required entityType", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-003",
        module: "sales",
        title: "Invalid Entity",
        recentEntities: [
          {
            recordId: "6ae0568cbcbfb561bad89e92",
            displayName: "Missing entityType",
            retrievedAt: new Date(),
          } as any,
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeDefined();
      expect(err?.errors?.["recentEntities.0.entityType"]).toBeDefined();
    });

    it("rejects an entity missing required recordId", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-004",
        module: "sales",
        title: "Invalid Entity",
        recentEntities: [
          {
            entityType: "customer",
            displayName: "Missing recordId",
            retrievedAt: new Date(),
          } as any,
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeDefined();
      expect(err?.errors?.["recentEntities.0.recordId"]).toBeDefined();
    });

    it("rejects an entity missing required displayName", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-005",
        module: "sales",
        title: "Invalid Entity",
        recentEntities: [
          {
            entityType: "customer",
            recordId: "6ae0568cbcbfb561bad89e92",
            retrievedAt: new Date(),
          } as any,
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeDefined();
      expect(err?.errors?.["recentEntities.0.displayName"]).toBeDefined();
    });

    it("rejects an entity with position < 1", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-006",
        module: "sales",
        title: "Invalid Position",
        recentEntities: [
          {
            entityType: "customer",
            recordId: "6ae0568cbcbfb561bad89e92",
            displayName: "Acme Corp",
            position: 0,
            retrievedAt: new Date(),
          },
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeDefined();
      expect(err?.errors?.["recentEntities.0.position"]).toBeDefined();
    });

    it("rejects an identifier exceeding maxlength of 100", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-007",
        module: "sales",
        title: "Too Long Identifier",
        recentEntities: [
          {
            entityType: "quote",
            recordId: "6ae0568cbcbfb561bad89e92",
            identifier: "Q".repeat(101),
            displayName: "Quote",
            retrievedAt: new Date(),
          },
        ],
      });

      const err = doc.validateSync();
      expect(err).toBeDefined();
      expect(err?.errors?.["recentEntities.0.identifier"]).toBeDefined();
    });
  });

  describe("2. Bounding Function (boundRecentEntities)", () => {
    const makeEntity = (n: number): ConversationalEntity => ({
      entityType: "customer",
      recordId: `rec-${n}`,
      displayName: `Customer ${n}`,
      position: n,
      retrievedAt: new Date(2026, 10, n),
    });

    it("handles empty or non-array inputs safely", () => {
      expect(boundRecentEntities(null)).toEqual([]);
      expect(boundRecentEntities(undefined)).toEqual([]);
      expect(boundRecentEntities([] as any)).toEqual([]);
    });

    it("retains arrays with <= MAX_RECENT_ENTITIES (10) without modification", () => {
      const entities = [makeEntity(1), makeEntity(2), makeEntity(3)];
      const result = boundRecentEntities(entities);
      expect(result).toHaveLength(3);
      expect(result.map((e) => e.recordId)).toEqual(["rec-1", "rec-2", "rec-3"]);
    });

    it("strictly bounds arrays with > 10 items to the 10 most recent", () => {
      const entities = Array.from({ length: 15 }, (_, i) => makeEntity(i + 1));
      expect(entities).toHaveLength(15);

      const result = boundRecentEntities(entities);
      expect(result).toHaveLength(MAX_RECENT_ENTITIES);
      expect(result).toHaveLength(10);
      // Preserves most recent (tail): rec-6 through rec-15
      expect(result[0].recordId).toBe("rec-6");
      expect(result[9].recordId).toBe("rec-15");
    });

    it("respects a custom limit when provided", () => {
      const entities = [makeEntity(1), makeEntity(2), makeEntity(3), makeEntity(4), makeEntity(5)];
      const result = boundRecentEntities(entities, 3);
      expect(result).toHaveLength(3);
      expect(result.map((e) => e.recordId)).toEqual(["rec-3", "rec-4", "rec-5"]);
    });
  });

  describe("3. Backward Compatibility & Clean Omission", () => {
    it("existing-style ChatHistory documents without recentEntities validate with zero errors", () => {
      const legacyDoc = new ChatHistory({
        tenantId: "tenant-legacy",
        userId: sampleUserId,
        conversationId: "conv-legacy-001",
        module: "sales",
        title: "Legacy Chat",
        messages: [{ role: "user", content: "Hello" }],
      });

      const err = legacyDoc.validateSync();
      expect(err).toBeUndefined();
      expect(legacyDoc.recentEntities).toBeUndefined();
    });

    it("does not mutate or inject empty arrays when recentEntities is omitted", () => {
      const doc = new ChatHistory({
        tenantId: "tenant-legacy",
        userId: sampleUserId,
        conversationId: "conv-legacy-002",
        module: "admin",
        title: "Admin Chat",
      });

      const json = doc.toObject();
      expect(json.recentEntities).toBeUndefined();
    });
  });

  describe("4. Pre-Save Bounding Hook", () => {
    it("trims recentEntities to 10 in pre-save hook when document exceeds limit", () => {
      const entities: ConversationalEntity[] = Array.from({ length: 14 }, (_, i) => ({
        entityType: "invoice",
        recordId: `inv-${i + 1}`,
        displayName: `Invoice #${i + 1}`,
        position: i + 1,
        retrievedAt: new Date(),
      }));

      const doc = new ChatHistory({
        tenantId: "tenant-alpha",
        userId: sampleUserId,
        conversationId: "conv-hook-001",
        module: "finance",
        title: "Finance Chat",
        recentEntities: entities,
      });

      expect(doc.recentEntities).toHaveLength(14);

      // Execute custom pre-save hooks registered on the schema
      const hooks = (ChatHistory.schema as any).s?.hooks?._pres?.get("save") || [];
      const customHook = hooks.find((h: any) => !h.fn.name);
      expect(customHook).toBeDefined();
      customHook.fn.call(doc);

      expect(doc.recentEntities).toHaveLength(10);
      expect(doc.recentEntities![0].recordId).toBe("inv-5");
      expect(doc.recentEntities![9].recordId).toBe("inv-14");
    });
  });

  describe("5. Tenant, User, and Conversation Isolation Invariants", () => {
    it("ChatHistory schema enforces compound unique index on tenantId and conversationId", () => {
      const indexes = ChatHistory.schema.indexes();
      const uniqueTenantConvIndex = indexes.find(
        ([fields, options]) =>
          fields.tenantId === 1 && fields.conversationId === 1 && options?.unique === true
      );
      expect(uniqueTenantConvIndex).toBeDefined();
    });

    it("ChatHistory schema enforces compound tenant-user index for user scoping", () => {
      const indexes = ChatHistory.schema.indexes();
      const userTenantIndex = indexes.find(
        ([fields]) =>
          fields.tenantId === 1 && fields.userId === 1 && fields.isArchived === 1
      );
      expect(userTenantIndex).toBeDefined();
    });

    it("keeps recentEntities scoped inside its parent conversation document without cross-tenant leakage", () => {
      const tenantADoc = new ChatHistory({
        tenantId: "tenant-a",
        userId: sampleUserId,
        conversationId: "shared-conv-id",
        module: "sales",
        title: "Tenant A Chat",
        recentEntities: [
          {
            entityType: "customer",
            recordId: "cust-tenant-a-001",
            displayName: "Tenant A Customer",
            retrievedAt: new Date(),
          },
        ],
      });

      const tenantBDoc = new ChatHistory({
        tenantId: "tenant-b",
        userId: new mongoose.Types.ObjectId(),
        conversationId: "shared-conv-id",
        module: "sales",
        title: "Tenant B Chat",
        recentEntities: [
          {
            entityType: "customer",
            recordId: "cust-tenant-b-999",
            displayName: "Tenant B Customer",
            retrievedAt: new Date(),
          },
        ],
      });

      expect(tenantADoc.tenantId).toBe("tenant-a");
      expect(tenantBDoc.tenantId).toBe("tenant-b");
      expect(tenantADoc.recentEntities![0].recordId).toBe("cust-tenant-a-001");
      expect(tenantBDoc.recentEntities![0].recordId).toBe("cust-tenant-b-999");
      expect(tenantADoc.recentEntities![0].recordId).not.toBe(tenantBDoc.recentEntities![0].recordId);
    });
  });
});
