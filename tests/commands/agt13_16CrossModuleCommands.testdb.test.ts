import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import CrmAccount from "@/models/crm/Account";
import CrmCase from "@/models/crm/Case";
import Employee from "@/models/hr/Employee";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ItemMaster from "@/models/shared/ItemMaster";
import LeaveRequest from "@/models/hr/LeaveRequest";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Organization from "@/models/admin/Organization";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import Project from "@/models/shared/Project";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Timesheet from "@/models/projects/Timesheet";
import CommandRun from "@/models/ai/CommandRun";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { GET as cmdListGet, POST as cmdCreatePost } from "@/app/api/v2/commands/route";
import { POST as cmdApprovePost } from "@/app/api/v2/commands/[id]/approve/route";
import { POST as cmdUndoPost } from "@/app/api/v2/commands/[id]/undo/route";
import { POST as cmdRejectPost } from "@/app/api/v2/commands/[id]/reject/route";
import { GET as cmdGet } from "@/app/api/v2/commands/[id]/route";
import LeaveBalance from "@/models/hr/LeaveBalance";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-agt13-16";
const oid = () => new mongoose.Types.ObjectId().toString();

const SALES_USER = { id: oid(), tenantId: T, role: "sales", name: "Sana", email: "sana@xm.test" };
const ADMIN_1 = { id: oid(), tenantId: T, role: "admin", name: "Kavya", email: "kavya@xm.test" };
const ADMIN_2 = { id: oid(), tenantId: T, role: "admin", name: "Rohan", email: "rohan@xm.test" };
const HR_MGR_1 = { id: oid(), tenantId: T, role: "hr", name: "Mira", email: "mira@xm.test" };
const HR_MGR_2 = { id: oid(), tenantId: T, role: "hr", name: "Vikram", email: "vikram@xm.test" };

function req(urlPath: string, method = "GET", body?: unknown) {
  return new NextRequest(new URL(urlPath, "http://localhost:3000"), {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
}

describe.skipIf(!runDb)("AGT-13..16 Cross-Module Describe & Approve End-to-End (27183)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      Party.init(),
      PartyRole.init(),
      ItemMaster.init(),
      Employee.init(),
      LeaveRequest.init(),
      Project.init(),
      SalesQuotation.init(),
      PurchaseRequisition.init(),
      InventoryTransfer.init(),
      ManufacturingOrder.init(),
      CrmAccount.init(),
      CrmCase.init(),
      LogisticsShipment.init(),
      Timesheet.init(),
      CommandRun.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 60_000);

  afterAll(async () => {
    await Promise.all([
      Organization.collection.deleteMany({ subdomain: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      ItemMaster.deleteMany({ tenantId: T }),
      Employee.deleteMany({ tenantId: T }),
      LeaveRequest.deleteMany({ tenantId: T }),
      Project.deleteMany({ tenantId: T }),
      SalesQuotation.deleteMany({ tenantId: T }),
      PurchaseRequisition.deleteMany({ tenantId: T }),
      InventoryTransfer.deleteMany({ tenantId: T }),
      ManufacturingOrder.deleteMany({ tenantId: T }),
      CrmAccount.deleteMany({ tenantId: T }),
      CrmCase.deleteMany({ tenantId: T }),
      LogisticsShipment.deleteMany({ tenantId: T }),
      Timesheet.deleteMany({ tenantId: T }),
      CommandRun.deleteMany({ tenantId: T }),
    ]);
  });

  beforeEach(async () => {
    const q = { tenantId: T };
    await Promise.all([
      Organization.collection.deleteMany({ subdomain: T }),
      Party.deleteMany(q),
      PartyRole.deleteMany(q),
      ItemMaster.deleteMany(q),
      Employee.deleteMany(q),
      LeaveRequest.deleteMany(q),
      Project.deleteMany(q),
      SalesQuotation.deleteMany(q),
      PurchaseRequisition.deleteMany(q),
      InventoryTransfer.deleteMany(q),
      ManufacturingOrder.deleteMany(q),
      CrmAccount.deleteMany(q),
      CrmCase.deleteMany(q),
      LogisticsShipment.deleteMany(q),
      Timesheet.deleteMany(q),
      CommandRun.deleteMany(q),
    ]);

    await Organization.collection.insertOne({
      name: "Stage7 Kernel Org",
      subdomain: T,
      ownerUserId: new mongoose.Types.ObjectId(ADMIN_1.id),
      isActive: true,
      settings: {
        country: "India",
        kernel: {
          sales: { enabled: true },
          procurement: { enabled: true },
          inventory: { enabled: true },
          manufacturing: { enabled: true },
          hr: { enabled: true },
          crm: { enabled: true },
          projects: { enabled: true },
        },
        modules: { logistics: { enabled: true } },
      },
    });

    const acme = await Party.create({
      tenantId: T,
      kind: "company",
      legalName: "Acme Traders Pvt Ltd",
      displayName: "Acme Traders",
      nameNorm: "acme traders",
      gstins: [],
      tags: [],
    });
    await PartyRole.create({ tenantId: T, partyId: acme._id, role: "customer", status: "active" });

    await ItemMaster.create([
      { tenantId: T, code: "STL-01", name: "Steel Rods", nameNorm: "steel rods", kind: "stock", uom: { base: "KG", conversions: [] }, status: "active" },
      { tenantId: T, code: "ELM-01", name: "Electric Motors", nameNorm: "electric motors", kind: "stock", uom: { base: "PCS", conversions: [] }, status: "active" },
    ]);

    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "EMP-101",
      firstName: "Rohan",
      lastName: "Verma",
      email: "rohan.v@xm.test",
      phone: "9876543219",
      designation: "Senior Engineer",
      dateOfJoining: new Date("2025-04-01T00:00:00.000Z"),
      salary: { basic: 60000, hra: 20000, grossSalary: 80000, netSalary: 80000 },
      leaveBalance: { casual: 10, sick: 8, earned: 12, unpaid: 0 },
      status: "active",
    });

    await LeaveRequest.create({
      tenantId: T,
      employeeId: emp._id,
      leaveType: "casual",
      startDate: new Date("2026-12-20T00:00:00.000Z"),
      endDate: new Date("2026-12-21T00:00:00.000Z"),
      totalDays: 2,
      reason: "Family function",
      status: "pending",
    });

    await Project.create({
      tenantId: T,
      name: "Apollo ERP",
      projectCode: "PRJ-APOLLO",
      status: "active",
      budget: 500_000,
    });
  });

  it("gates Stage 7 commands strictly by tenant kernel flags and role RBAC", async () => {
    vi.mocked(auth).mockResolvedValue({ user: SALES_USER } as any);
    const listEnabled = await (await cmdListGet(req("/api/v2/commands"))).json();
    expect(listEnabled.catalog.map((c: any) => c.id)).toEqual(["sales.quote.create"]);

    // Turning off kernel flags removes Stage 7 commands immediately
    await Organization.updateOne({ subdomain: T }, { $set: { "settings.kernel.sales.enabled": false } });
    const listDisabled = await (await cmdListGet(req("/api/v2/commands"))).json();
    expect(listDisabled.catalog).toEqual([]);
  });

  it("proposes, approves, executes, and U2-cancels across Sales, Procurement, Inventory, Manufacturing, CRM, Logistics, Projects, and SoD-enforces HR leave", async () => {
    // 1. Sales quote by sales user
    vi.mocked(auth).mockResolvedValue({ user: SALES_USER } as any);
    const sqCreate = await (await cmdCreatePost(req("/api/v2/commands", "POST", { text: "Create quote of ₹50,000 for Acme Traders for Cloud Implementation" }))).json();
    expect(sqCreate.outcome).toBe("proposed");
    const sqExec = await (await cmdApprovePost(req(`/api/v2/commands/${sqCreate.run._id}/approve`, "POST"), { params: Promise.resolve({ id: sqCreate.run._id }) })).json();
    expect(sqExec.docId).toBeTruthy();
    expect((await SalesQuotation.findById(sqExec.docId).lean<any>())?.status).toBe("draft");
    const sqUndo = await cmdUndoPost(req(`/api/v2/commands/${sqCreate.run._id}/undo`, "POST", { reason: "retest" }), { params: Promise.resolve({ id: sqCreate.run._id }) });
    expect(sqUndo.status).toBe(200);
    expect((await SalesQuotation.findById(sqExec.docId).lean<any>())?.status).toBe("cancelled");

    // 2. Admin approves Procurement requisition, Inventory transfer, Manufacturing MO, CRM case, Logistics shipment, Project timesheet + U2 undo
    const cases: Array<{ text: string; verifyCreated: (id: string) => Promise<void>; verifyUndone: (id: string) => Promise<void> }> = [
      {
        text: "Request 20 Laptops for procurement",
        verifyCreated: async (id) => expect((await PurchaseRequisition.findById(id).lean<any>())?.state).toBe("draft"),
        verifyUndone: async (id) => expect((await PurchaseRequisition.findById(id).lean<any>())?.state).toBe("cancelled"),
      },
      {
        text: "Stock transfer 25 Steel Rods inside warehouse",
        verifyCreated: async (id) => expect((await InventoryTransfer.findById(id).lean<any>())?.state).toBe("draft"),
        verifyUndone: async (id) => expect((await InventoryTransfer.findById(id).lean<any>())?.state).toBe("cancelled"),
      },
      {
        text: "Produce 10 Electric Motors",
        verifyCreated: async (id) => expect((await ManufacturingOrder.findById(id).lean<any>())?.productionStatus).toBeTruthy(),
        verifyUndone: async (id) => expect((await ManufacturingOrder.findById(id).lean<any>())?.productionStatus).toMatch(/cancel/i),
      },
      {
        text: "Open support case for Acme Traders: Shipment delayed",
        verifyCreated: async (id) => expect((await CrmCase.findById(id).lean<any>())?.status).toBe("New"),
        verifyUndone: async (id) => expect((await CrmCase.findById(id).lean<any>())?.status).toBe("Closed"),
      },
      {
        text: "Book shipment from Mumbai to Delhi via road for ₹1,50,000",
        verifyCreated: async (id) => expect((await LogisticsShipment.findById(id).lean<any>())?.state).toBe("draft"),
        verifyUndone: async (id) => expect((await LogisticsShipment.findById(id).lean<any>())?.state).toBe("cancelled"),
      },
      {
        text: "Log 8 hours for Rohan Verma on Apollo ERP",
        verifyCreated: async (id) => expect((await Timesheet.findById(id).lean<any>())?.totalHours).toBe(8),
        verifyUndone: async (id) => expect((await Timesheet.findById(id).lean<any>())?.state).toBe("rejected"),
      },
    ];

    for (const tc of cases) {
      vi.mocked(auth).mockResolvedValue({ user: ADMIN_1 } as any);
      const cr = await (await cmdCreatePost(req("/api/v2/commands", "POST", { text: tc.text }))).json();
      expect(cr.outcome, tc.text).toBe("proposed");
      const ex = await (await cmdApprovePost(req(`/api/v2/commands/${cr.run._id}/approve`, "POST"), { params: Promise.resolve({ id: cr.run._id }) })).json();
      expect(ex.docId, tc.text).toBeTruthy();
      await tc.verifyCreated(ex.docId);

      const un = await cmdUndoPost(req(`/api/v2/commands/${cr.run._id}/undo`, "POST", { reason: "cancel test" }), { params: Promise.resolve({ id: cr.run._id }) });
      expect(un.status, tc.text).toBe(200);
      await tc.verifyUndone(ex.docId);
    }

    // 3. HR leave approval enforces SoD when requester == approver
    vi.mocked(auth).mockResolvedValue({ user: HR_MGR_1 } as any);
    const hrCr = await (await cmdCreatePost(req("/api/v2/commands", "POST", { text: "Approve leave for Rohan Verma" }))).json();
    expect(hrCr.outcome).toBe("proposed");
    const selfApprove = await cmdApprovePost(req(`/api/v2/commands/${hrCr.run._id}/approve`, "POST"), { params: Promise.resolve({ id: hrCr.run._id }) });
    expect(selfApprove.status).toBe(403);

    vi.mocked(auth).mockResolvedValue({ user: HR_MGR_2 } as any);
    const secondApprove = await cmdApprovePost(req(`/api/v2/commands/${hrCr.run._id}/approve`, "POST"), { params: Promise.resolve({ id: hrCr.run._id }) });
    expect(secondApprove.status).toBe(200);
    const lv = await LeaveRequest.findOne({ tenantId: T }).lean<any>();
    expect(lv?.status).toBe("approved");
  });

  it("F39 #6: switching a module off closes its existing runs (get, approve, reject) for everyone", async () => {
    vi.mocked(auth).mockResolvedValue({ user: SALES_USER } as any);
    const cr = await (await cmdCreatePost(req("/api/v2/commands", "POST", { text: "Create quote of ₹50,000 for Acme Traders for Cloud Implementation" }))).json();
    expect(cr.outcome).toBe("proposed");
    await Organization.updateOne({ subdomain: T }, { $set: { "settings.kernel.sales.enabled": false } });
    const p = { params: Promise.resolve({ id: cr.run._id }) };
    vi.mocked(auth).mockResolvedValue({ user: ADMIN_1 } as any);
    for (const res of [
      await cmdGet(req(`/api/v2/commands/${cr.run._id}`), { params: Promise.resolve({ id: cr.run._id }) }),
      await cmdApprovePost(req(`/api/v2/commands/${cr.run._id}/approve`, "POST"), p),
      await cmdRejectPost(req(`/api/v2/commands/${cr.run._id}/reject`, "POST", { reason: "x" }), { params: Promise.resolve({ id: cr.run._id }) }),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("MODULE_DISABLED");
    }
    expect(await SalesQuotation.countDocuments({ tenantId: T })).toBe(0);
  });

  it("F39 #5: sales quote, logistics shipment and HR leave decision write inside the command transaction", async () => {
    const sessions: unknown[] = [];
    const grab = (opts: any) => sessions.push(opts?.session ?? null);
    const spies = [SalesQuotation, LogisticsShipment].map((M: any) => {
      const orig = M.create.bind(M);
      return vi.spyOn(M, "create").mockImplementation(((docs: any, opts: any) => { grab(opts); return orig(docs, opts); }) as any);
    });
    const balOrig = LeaveBalance.findOneAndUpdate.bind(LeaveBalance);
    spies.push(vi.spyOn(LeaveBalance, "findOneAndUpdate").mockImplementation(((f: any, u: any, o: any) => { grab(o); return balOrig(f, u, o); }) as any) as any);
    try {
      const approve = async (user: any, approver: any, text: string) => {
        vi.mocked(auth).mockResolvedValue({ user } as any);
        const cr = await (await cmdCreatePost(req("/api/v2/commands", "POST", { text }))).json();
        expect(cr.outcome, text).toBe("proposed");
        vi.mocked(auth).mockResolvedValue({ user: approver } as any);
        const res = await cmdApprovePost(req(`/api/v2/commands/${cr.run._id}/approve`, "POST"), { params: Promise.resolve({ id: cr.run._id }) });
        expect(res.status, text).toBe(200);
      };
      await approve(SALES_USER, SALES_USER, "Create quote of ₹50,000 for Acme Traders for Cloud Implementation");
      await approve(ADMIN_1, ADMIN_1, "Book shipment from Mumbai to Delhi via road for ₹1,50,000");
      await approve(HR_MGR_1, HR_MGR_2, "Approve leave for Rohan Verma");
      expect(sessions.length).toBeGreaterThanOrEqual(3);
      expect(sessions.every((s) => s instanceof mongoose.mongo.ClientSession)).toBe(true);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
