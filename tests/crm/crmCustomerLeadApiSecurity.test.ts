import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Mock auth and dbConnect
const {
  mockAuth,
  mockCustomerCreate,
  mockCustomerFind,
  mockCustomerFindOne,
  mockCustomerFindOneAndUpdate,
  mockCustomerFindOneAndDelete,
  mockLeadCreate,
  mockLeadFind,
  mockLeadFindOne,
  mockLeadFindOneAndUpdate,
  mockLeadCountDocuments,
  mockActivityCreate,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockCustomerCreate: vi.fn(),
  mockCustomerFind: vi.fn(),
  mockCustomerFindOne: vi.fn(),
  mockCustomerFindOneAndUpdate: vi.fn(),
  mockCustomerFindOneAndDelete: vi.fn(),
  mockLeadCreate: vi.fn(),
  mockLeadFind: vi.fn(),
  mockLeadFindOne: vi.fn(),
  mockLeadFindOneAndUpdate: vi.fn(),
  mockLeadCountDocuments: vi.fn(),
  mockActivityCreate: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/crm/leadScoring", () => ({
  calculateLeadScore: vi.fn().mockReturnValue(75),
  scoreLeadWithAi: vi.fn().mockResolvedValue({ score: 75, insight: { ok: false } }),
}));
vi.mock("@/lib/crm/ai/recordInsight", () => ({ recordAiInsight: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/ai/brain/audit", () => ({ recordAiAction: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/sales/Customer", () => ({
  default: {
    create: mockCustomerCreate,
    find: mockCustomerFind,
    findOne: mockCustomerFindOne,
    findOneAndUpdate: mockCustomerFindOneAndUpdate,
    findOneAndDelete: mockCustomerFindOneAndDelete,
  },
}));

vi.mock("@/models/crm/Lead", () => ({
  default: {
    create: mockLeadCreate,
    find: mockLeadFind,
    findOne: mockLeadFindOne,
    findOneAndUpdate: mockLeadFindOneAndUpdate,
    countDocuments: mockLeadCountDocuments,
    schema: { paths: {} },
  },
}));

vi.mock("@/models/crm/Activity", () => ({
  default: { create: mockActivityCreate },
}));

vi.mock("@/models/sales/SalesInvoice", () => ({
  SalesInvoice: { find: vi.fn().mockReturnValue({ lean: () => Promise.resolve([]) }) },
}));
vi.mock("@/models/sales/SalesView", () => ({
  default: { countDocuments: vi.fn().mockResolvedValue(1), findOne: vi.fn().mockReturnValue({ lean: () => null }) },
}));

import { GET as customerGET, POST as customerPOST } from "@/app/api/sales/customers/route";
import { GET as customerIdGET, PATCH as customerIdPATCH, DELETE as customerIdDELETE } from "@/app/api/sales/customers/[id]/route";
import { GET as leadGET, POST as leadPOST } from "@/app/api/crm/leads/route";
import { GET as leadIdGET, PUT as leadIdPUT, DELETE as leadIdDELETE } from "@/app/api/crm/leads/[id]/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CRM & Customer API Security, Tenant Isolation & Validation", () => {
  describe("Customer Management & Tenant Isolation", () => {
    it("Customer GET returns 401 when session is missing or lacks tenantId", async () => {
      mockAuth.mockResolvedValue(null);
      const res = await customerGET(new Request("http://localhost/api/sales/customers"));
      expect(res.status).toBe(401);

      mockAuth.mockResolvedValue({ user: { id: "u1" } }); // No tenantId!
      const res2 = await customerGET(new Request("http://localhost/api/sales/customers"));
      expect(res2.status).toBe(401);
      const body = await res2.json();
      expect(body.error).toMatch(/tenant context missing/i);
    });

    it("Customer POST rejects missing displayName with 400", async () => {
      mockAuth.mockResolvedValue({ user: { id: "u1", tenantId: "tenant-a", role: "sales" } });
      const req = new Request("http://localhost/api/sales/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ header: {} }),
      });
      const res = await customerPOST(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/Display Name is required/i);
      expect(mockCustomerCreate).not.toHaveBeenCalled();
    });

    it("Customer POST overrides client-forged tenantId with session tenantId", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "sales" } });
      mockCustomerCreate.mockResolvedValue({ _id: "cust-1", tenantId: "tenant-alpha" });

      const req = new Request("http://localhost/api/sales/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          header: { displayName: "Acme Corp" },
          tenantId: "forged-tenant-beta", // Attempted forged tenant
        }),
      });

      const res = await customerPOST(req);
      expect(res.status).toBe(201);
      expect(mockCustomerCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-alpha", // Must be session tenant!
          createdBy: "user-alpha",
        })
      );
    });

    it("Customer PATCH [id] returns 404 when target customer belongs to another tenant", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "sales" } });
      mockCustomerFindOneAndUpdate.mockResolvedValue(null); // Foreign tenant -> query { _id, tenantId: "tenant-alpha" } yields null

      const req = new Request("http://localhost/api/sales/customers/foreign-cust", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ header: { displayName: "Updated Name" } }),
      });

      const res = await customerIdPATCH(req, { params: Promise.resolve({ id: "foreign-cust" }) });
      expect(res.status).toBe(404);
      expect(mockCustomerFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "foreign-cust", tenantId: "tenant-alpha" },
        expect.anything(),
        expect.anything()
      );
    });

    it("Customer DELETE [id] returns 404 when target customer belongs to another tenant", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "sales" } });
      mockCustomerFindOneAndDelete.mockResolvedValue(null);

      const req = new Request("http://localhost/api/sales/customers/foreign-cust", { method: "DELETE" });
      const res = await customerIdDELETE(req, { params: Promise.resolve({ id: "foreign-cust" }) });
      expect(res.status).toBe(404);
      expect(mockCustomerFindOneAndDelete).toHaveBeenCalledWith({ _id: "foreign-cust", tenantId: "tenant-alpha" });
    });
  });

  describe("Lead Management, Status Lifecycle & RBAC", () => {
    it("Lead POST returns 400 when required fields (lead_name, source, owner_id) are missing", async () => {
      mockAuth.mockResolvedValue({ user: { id: "u1", tenantId: "tenant-a", role: "admin" } });
      const req = new NextRequest("http://localhost/api/crm/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lead_name: "John Doe" }), // missing source & owner_id
      });
      const res = await leadPOST(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toMatch(/Missing required fields/i);
      expect(mockLeadCreate).not.toHaveBeenCalled();
    });

    it("Lead POST detects duplicate phone/email in same tenant and returns 409", async () => {
      mockAuth.mockResolvedValue({ user: { id: "u1", tenantId: "tenant-a", role: "admin" } });
      mockLeadFindOne.mockReturnValue({
        lean: () => Promise.resolve({ _id: "existing-lead", email: "lead@example.com" }),
      });

      const req = new NextRequest("http://localhost/api/crm/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lead_name: "Duplicate Candidate",
          source: "Website",
          owner_id: "507f1f77bcf86cd799439011",
          email: "lead@example.com",
        }),
      });

      const res = await leadPOST(req);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.duplicate).toBe(true);
      expect(mockLeadCreate).not.toHaveBeenCalled();
    });

    it("Lead POST overrides client tenantId with session tenantId and saves", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "admin" } });
      mockLeadFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });
      mockLeadCreate.mockResolvedValue({ _id: "lead-new", lead_name: "Valid Lead" });

      const req = new NextRequest("http://localhost/api/crm/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lead_name: "Valid Lead",
          source: "Direct",
          owner_id: "507f1f77bcf86cd799439011",
          tenantId: "hacked-tenant",
        }),
      });

      const res = await leadPOST(req);
      expect(res.status).toBe(200);
      expect(mockLeadCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-alpha",
          createdBy: "user-alpha",
        })
      );
    });

    it("Lead PUT rejects transition to Disqualified without disqualification_reason (422)", async () => {
      mockAuth.mockResolvedValue({ user: { id: "u1", tenantId: "tenant-a", role: "admin" } });
      const mockLeadDoc = {
        _id: "lead-1",
        status: "New",
        tenantId: "tenant-a",
        save: vi.fn(),
      };
      mockLeadFindOne.mockResolvedValue(mockLeadDoc);

      const req = new NextRequest("http://localhost/api/crm/leads/lead-1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "Disqualified" }), // Missing disqualification_reason
      });

      const res = await leadIdPUT(req, { params: Promise.resolve({ id: "lead-1" }) });
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.message).toMatch(/Disqualification reason required/i);
      expect(mockLeadDoc.save).not.toHaveBeenCalled();
    });

    it("Lead PUT rejects direct transition to Converted via PUT (must use /convert) (422)", async () => {
      mockAuth.mockResolvedValue({ user: { id: "u1", tenantId: "tenant-a", role: "admin" } });
      const mockLeadDoc = {
        _id: "lead-1",
        status: "Qualified",
        tenantId: "tenant-a",
        save: vi.fn(),
      };
      mockLeadFindOne.mockResolvedValue(mockLeadDoc);

      const req = new NextRequest("http://localhost/api/crm/leads/lead-1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "Converted" }),
      });

      const res = await leadIdPUT(req, { params: Promise.resolve({ id: "lead-1" }) });
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.message).toMatch(/Use \/convert endpoint/i);
      expect(mockLeadDoc.save).not.toHaveBeenCalled();
    });

    it("Lead PUT returns 404 when target lead belongs to another tenant", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "admin" } });
      mockLeadFindOne.mockResolvedValue(null); // Foreign tenant -> null

      const req = new NextRequest("http://localhost/api/crm/leads/foreign-lead", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: "Some note" }),
      });

      const res = await leadIdPUT(req, { params: Promise.resolve({ id: "foreign-lead" }) });
      expect(res.status).toBe(404);
      expect(mockLeadFindOne).toHaveBeenCalledWith({ _id: "foreign-lead", tenantId: "tenant-alpha" });
    });

    it("Lead DELETE soft-deletes with Disqualified and 'Deleted' reason scoped to tenant", async () => {
      mockAuth.mockResolvedValue({ user: { id: "user-alpha", tenantId: "tenant-alpha", role: "admin" } });
      mockLeadFindOneAndUpdate.mockResolvedValue({ _id: "lead-1", status: "Disqualified", disqualification_reason: "Deleted" });

      const req = new NextRequest("http://localhost/api/crm/leads/lead-1", { method: "DELETE" });
      const res = await leadIdDELETE(req, { params: Promise.resolve({ id: "lead-1" }) });
      expect(res.status).toBe(200);

      expect(mockLeadFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "lead-1", tenantId: "tenant-alpha" },
        { status: "Disqualified", disqualification_reason: "Deleted" },
        { new: true }
      );
    });
  });
});

