/**
 * Batch 7: Cross-Module Integration Regression Suite (Database-Backed)
 * Exercises actual Mongoose models, schemas, tenant filtering, persistence and verification
 * against a disposable local MongoDB instance.
 *
 * External LLM calls (callClaudeForTenant) and payment/email gateways are deterministically mocked.
 * Zero Atlas connections. Guarded by assertSafeTestMongoUri.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { assertSafeTestMongoUri } from "../setup/mongoSafety";

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "507f1f77bcf86cd799439001", tenantId: "tenant-cm-main", role: "admin" },
  })),
}));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";

import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Project from "@/models/shared/Project";
import AdminTask from "@/models/admin/Task";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import StockTransfer from "@/models/inventory/StockTransfer";
import Employee from "@/models/hr/Employee";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Product from "@/models/inventory/Product";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import CrmAuditLog from "@/models/crm/CrmAuditLog";

import { confirmPlan } from "@/lib/ai/brain/executor";
import { WRITE_TOOLS } from "@/lib/ai/brain/catalogue";
import { COMMAND_ACTIONS } from "@/lib/ai/commandActions";
import * as catalogue from "@/lib/ai/brain/catalogue";
import * as audit from "@/lib/ai/brain/audit";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const PORT = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const TEST_DB_NAME = `aupulens_test_crossmodule_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const TEST_URI = `mongodb://127.0.0.1:${PORT}/${TEST_DB_NAME}`;

const T_MAIN = "tenant-cm-main";
const T_OTHER = "tenant-cm-other";
const USER_ID = "507f1f77bcf86cd799439001";
const SCOPE = { tenantId: T_MAIN, userId: USER_ID, role: "admin" };

describe.skipIf(!run)("Batch 7: AI Brain Cross-Module Database Integration Regression Suite", () => {
  beforeAll(async () => {
    assertSafeTestMongoUri(TEST_URI);
    process.env.MONGODB_URI = TEST_URI;
    await connectDB();
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);

    // Seed test users
    await User.create([
      { _id: USER_ID, tenantId: T_MAIN, email: "admin@main.test", role: "admin", name: "Main Admin", phone: "+919999911111", password: "Password123!" },
      { _id: new mongoose.Types.ObjectId(), tenantId: T_OTHER, email: "other@other.test", role: "admin", name: "Other Admin", phone: "+919999922222", password: "Password123!" },
    ]);

    // Seed test organizations to satisfy workspace module access gates
    await Organization.create([
      {
        subdomain: T_MAIN,
        name: "Main Test Org",
        ownerUserId: new mongoose.Types.ObjectId(USER_ID),
        tier: "enterprise",
        isActive: true,
        subscriptionStatus: "active",
        settings: {
          enabledModules: ["crm", "sales", "finance", "inventory", "hr", "project", "projects", "manufacturing", "admin"],
        },
      },
      {
        subdomain: T_OTHER,
        name: "Other Test Org",
        ownerUserId: new mongoose.Types.ObjectId(),
        tier: "enterprise",
        isActive: true,
        subscriptionStatus: "active",
        settings: {
          enabledModules: ["crm", "sales", "finance", "inventory", "hr", "project", "projects", "manufacturing", "admin"],
        },
      },
    ]);
  }, 60_000);

  afterEach(async () => {
    // Clean up dynamic proposal documents between tests (CrmAuditLog is immutable by schema design)
    await AiCommandProposal.deleteMany({ tenantId: { $in: [T_MAIN, T_OTHER] } });
  });

  afterAll(async () => {
    try {
      if (mongoose.connection.readyState !== 0) {
        expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
      }
    } catch {
      // Disconnection safety
    }
  });

  // Helper to construct, save and execute an AiCommandProposal in the test DB
  async function runBrainProposal(steps: any[], conversationId = `conv-${randomUUID().slice(0, 8)}`) {
    const proposal = await AiCommandProposal.create({
      tenantId: SCOPE.tenantId,
      userId: SCOPE.userId,
      module: "admin",
      actionType: "ai_plan",
      status: "proposed",
      expiresAt: new Date(Date.now() + 600000),
      params: {
        conversationId,
        steps: steps.map((s) => ({ ...s, status: "pending" })),
      },
    });

    return { proposal, outcome: await confirmPlan(SCOPE, conversationId) };
  }

  describe("Workflow A: CRM / Sales (Customer → Quote with GST Totals)", () => {
    it("creates Customer and linked draft SalesQuotation, verifying precision totals and tenant scoping", async () => {
      const { outcome } = await runBrainProposal([
        {
          tool: "create_customer",
          args: { name: "Apex Green Energy", email: "contact@apexgreen.in", phone: "+919876543211", gstin: "27AABCU9603R1ZM", is_company: true },
          summary: 'Create customer "Apex Green Energy"',
        },
        {
          tool: "create_quote",
          args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Solar Inverter 5kW", quantity: 2, unitPrice: 45000, taxRate: 18 }] },
          summary: 'Create quote for "Apex Green Energy"',
          dependsOn: [1],
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 2 steps completed and verified");

      // Verify real Customer persisted in MongoDB
      const cust = await Customer.findOne({ tenantId: T_MAIN, "header.name": "Apex Green Energy" }).lean<any>();
      expect(cust).toBeDefined();
      expect(cust.contact_details?.email).toBe("contact@apexgreen.in");

      // Verify real SalesQuotation persisted in MongoDB
      const quote = await SalesQuotation.findOne({ tenantId: T_MAIN, customerId: cust._id }).lean<any>();
      expect(quote).toBeDefined();
      expect(quote.status).toBe("draft");
      expect(quote.lineItems?.length).toBe(1);
      // 2 * 45,000 = 90,000; 18% GST = 16,200; Total = 106,200
      expect(Math.abs((Number(quote.totalAmount) || 0) - 106200)).toBeLessThanOrEqual(0.01);

      // Tenant isolation: other tenant cannot see or verify this quote
      const otherView = await SalesQuotation.findOne({ tenantId: T_OTHER, customerId: cust._id }).lean();
      expect(otherView).toBeNull();
    });

    it("rejects quote creation when referencing a customer belonging to another workspace", async () => {
      // Seed customer in other workspace
      const otherCust = await Customer.create({
        tenantId: T_OTHER,
        header: { name: "Cross Tenant Customer", displayName: "Cross Tenant Customer", is_company: true },
        contact_details: { email: "cross@other.test" },
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });

      const { outcome } = await runBrainProposal([
        {
          tool: "create_quote",
          args: { customerId: String(otherCust._id), lineItems: [{ description: "Inverter", quantity: 1, unitPrice: 25000, gstRate: 18 }] },
          summary: 'Create quote for cross-tenant customer',
        },
      ]);

      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Customer not found in your workspace");
    });
  });

  describe("Workflow B: Sales → Projects (Customer → Project → Project Task)", () => {
    it("creates customer, project, and linked project task verifying foreign key relationships and audit log", async () => {
      const { outcome } = await runBrainProposal([
        {
          tool: "create_customer",
          args: { name: "Nova Infra", email: "nova@infra.test", phone: "+919876543212" },
          summary: 'Create customer "Nova Infra"',
        },
        {
          tool: "create_project",
          args: { name: "Nova Metro Line", priority: "high" },
          summary: 'Create project "Nova Metro Line"',
        },
        {
          tool: "create_project_task",
          args: { projectId: "{{step:2.id}}", title: "Foundation Soil Testing", priority: "urgent" },
          summary: 'Create task "Foundation Soil Testing"',
          dependsOn: [2],
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 3 steps completed and verified");

      // Verify real Project in MongoDB
      const proj = await Project.findOne({ tenantId: T_MAIN, name: "Nova Metro Line" }).lean<any>();
      expect(proj).toBeDefined();

      // Verify real Task in MongoDB linked to Project
      const task = await AdminTask.findOne({ tenantId: T_MAIN, title: "Foundation Soil Testing" }).lean<any>();
      expect(task).toBeDefined();
      expect(String(task.project)).toBe(String(proj._id));
      expect(task.priority).toBe("urgent");

      // Verify CrmAuditLog recorded entries
      const logs = await CrmAuditLog.find({ tenantId: T_MAIN, record_type: "AdminTask" }).lean<any[]>();
      expect(logs.length).toBeGreaterThanOrEqual(1);
    });

    it("rejects task creation on a completed project via precheck", async () => {
      // Seed completed project directly in DB
      const completedProj = await Project.create({
        tenantId: T_MAIN,
        name: "Finished Bridge",
        status: "completed",
        owner: new mongoose.Types.ObjectId(USER_ID),
      });

      const { outcome } = await runBrainProposal([
        {
          tool: "create_project_task",
          args: { projectId: String(completedProj._id), title: "Late Task Modification" },
          summary: 'Create task on finished project',
        },
      ]);

      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain('Cannot add tasks to a completed project ("Finished Bridge")');

      // Verify no task was created in DB
      const taskCount = await AdminTask.countDocuments({ tenantId: T_MAIN, title: "Late Task Modification" });
      expect(taskCount).toBe(0);
    });
  });

  describe("Workflow C: Sales → Finance (Sequential Independent Drafts)", () => {
    it("creates Customer, SaleOrder, and SalesInvoice sequentially with accurate financial precision", async () => {
      const { outcome } = await runBrainProposal([
        {
          tool: "create_customer",
          args: { name: "Quantum Hydraulics", email: "qh@hydraulics.test", phone: "+919876543213" },
          summary: 'Create customer "Quantum Hydraulics"',
        },
        {
          tool: "create_sales_order",
          args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Hydraulic Pump 10HP", quantity: 2, unitPrice: 30000, taxRate: 18 }] },
          summary: 'Create sales order for "Quantum Hydraulics"',
          dependsOn: [1],
        },
        {
          tool: "create_invoice",
          args: { customerId: "{{step:1.id}}", lineItems: [{ description: "Hydraulic Pump 10HP", quantity: 2, unitPrice: 30000, taxRate: 18 }] },
          summary: 'Create invoice for "Quantum Hydraulics"',
          dependsOn: [1],
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 3 steps completed and verified");

      const cust = await Customer.findOne({ tenantId: T_MAIN, "header.name": "Quantum Hydraulics" }).lean<any>();
      expect(cust).toBeDefined();

      // Verify SaleOrder persisted with draft status and financial total: 2 * 30,000 + 18% = 70,800
      const so = await SaleOrder.findOne({ tenantId: T_MAIN, "header.partnerId": cust._id }).lean<any>();
      expect(so).toBeDefined();
      expect(so.salesOrderStatus).toBe("draft");
      expect(Math.abs(Number(so.totals?.amountTotal) - 70800)).toBeLessThanOrEqual(0.01);

      // Focused regression assertions: customerId exists ONLY under header.partnerId (not top-level customerId)
      expect(so.customerId).toBeUndefined();
      expect(String(so.header?.partnerId)).toBe(String(cust._id));

      // Direct verify callback invocation on the real persisted SaleOrder with projection of header.partnerId
      const directVerify = await WRITE_TOOLS.create_sales_order.verify(
        String(so._id),
        { customerId: String(cust._id), lineItems: [{ description: "Hydraulic Pump 10HP", quantity: 2, unitPrice: 30000, taxRate: 18 }] },
        T_MAIN
      );
      expect(directVerify).toBe(true);

      // Confirm verification rejects when customer ID does not match header.partnerId
      const mismatchVerify = await WRITE_TOOLS.create_sales_order.verify(
        String(so._id),
        { customerId: new mongoose.Types.ObjectId().toString() },
        T_MAIN
      );
      expect(mismatchVerify).toBe(false);

      // Verify SalesInvoice persisted with draft status and financial total
      const inv = await SalesInvoice.findOne({ tenantId: T_MAIN, customerId: cust._id }).lean<any>();
      expect(inv).toBeDefined();
      expect(inv.status).toBe("draft");
      expect(Math.abs(Number(inv.totalAmount) - 70800)).toBeLessThanOrEqual(0.01);
    });
  });

  describe("Workflow D: Finance → Inventory (PO Approval Boundary)", () => {
    it("D.A: Draft PO rejection: rejects goods receipt against draft PO in precheck before any receipt write", async () => {
      // Seed supplier customer and product in workspace
      await Customer.create({
        tenantId: T_MAIN,
        header: { name: "Standard Steel", displayName: "Standard Steel", is_company: true },
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });
      await Product.create({
        tenantId: T_MAIN,
        header: { name: "Steel Beam" },
        tab_general_information: { type: "consu" },
        sku: "STEEL-BEAM-100",
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });

      // Step 1: create draft PO via Brain
      // Step 2: attempt create_goods_receipt referencing {{step:1.name}}
      const { outcome } = await runBrainProposal([
        {
          tool: "create_purchase_order",
          args: { supplierName: "Standard Steel", lines: [{ product: "Steel Beam", qty: 20, unitPrice: 1200 }] },
          summary: 'Create purchase order for "Standard Steel"',
        },
        {
          tool: "create_goods_receipt",
          args: { purchaseOrder: "{{step:1.name}}", receiveAll: true },
          summary: 'Create goods receipt against purchase order',
          dependsOn: [1],
        },
      ]);

      expect(outcome.ranAny).toBe(true); // Step 1 ran
      expect(outcome.message).toContain("Partly done: 1 of 2 steps completed");
      expect(outcome.message).toContain("is draft; goods can only be received against an approved purchase order");

      // Verify PO exists in draft status
      const po = await PurchaseOrder.findOne({ tenantId: T_MAIN, "orderLines.0.name": "Steel Beam" }).lean<any>();
      expect(po).toBeDefined();
      expect(po.status).toBe(DOCUMENT_STATUS.DRAFT);

      // Verify zero receipts created in DB
      const receiptCount = await StockTransfer.countDocuments({ tenantId: T_MAIN, "header.sourceDocument": po.name });
      expect(receiptCount).toBe(0);
    });

    it("D.B: Approved PO success: prepares approved PO fixture, then executes create_goods_receipt via Brain", async () => {
      // 1. Controlled fixture setup
      const supplier = await Customer.create({
        tenantId: T_MAIN,
        header: { name: "Approved Supplier Corp", displayName: "Approved Supplier Corp", is_company: true },
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });
      const product = await Product.create({
        tenantId: T_MAIN,
        header: { name: "Industrial Copper Wire" },
        tab_general_information: { type: "consu" },
        sku: "CU-WIRE-100",
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });
      const approvedPo = await PurchaseOrder.create({
        tenantId: T_MAIN,
        name: `PO/2026/${randomUUID().slice(0, 4).toUpperCase()}`,
        partnerId: supplier._id,
        status: DOCUMENT_STATUS.APPROVED,
        orderLines: [
          {
            productId: product._id,
            name: "Industrial Copper Wire",
            productQty: 100,
            receivedQty: 0,
            billedQty: 0,
            priceUnit: 450,
            priceSubtotal: 45000,
            taxIds: [],
          },
        ],
        totals: { amountUntaxed: 45000, amountTax: 0, amountTotal: 45000 },
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });

      // 2. Execute goods receipt via Brain
      const { outcome } = await runBrainProposal([
        {
          tool: "create_goods_receipt",
          args: { purchaseOrder: approvedPo.name, receiveAll: true },
          summary: `Record goods received against ${approvedPo.name}`,
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 1 step completed and verified");

      // 3. Verify real StockTransfer in MongoDB
      const receipt = await StockTransfer.findOne({ tenantId: T_MAIN, "header.sourceDocument": approvedPo.name }).lean<any>();
      expect(receipt).toBeDefined();
      expect(receipt.status).toBe(DOCUMENT_STATUS.PENDING_APPROVAL);
      expect(receipt.qcStatus).toBe("pending");
      expect(receipt.header?.sourceDocument).toBe(approvedPo.name);
    });
  });

  describe("Workflow E: HR (Leave Request Scoping & Business Rules)", () => {
    it("rejects leave request for inactive employee in precheck before write", async () => {
      const inactiveEmp = await Employee.create({
        tenantId: T_MAIN,
        employeeCode: `EMP-INACT-${randomUUID().slice(0, 4)}`,
        firstName: "Former",
        lastName: "Staff",
        email: "former@staff.test",
        phone: "+919999900011",
        dateOfJoining: new Date("2023-01-01"),
        name: "Former Staff",
        status: "inactive",
      });

      const { outcome } = await runBrainProposal([
        {
          tool: "create_leave_request",
          args: { employee: "Former Staff", employeeId: String(inactiveEmp._id), leaveType: "casual", startDate: "2026-11-20", reason: "Personal work" },
          summary: "Submit leave request for inactive employee",
        },
      ]);

      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Cannot submit leave for inactive employee");
      const count = await LeaveRequest.countDocuments({ tenantId: T_MAIN, employeeId: inactiveEmp._id });
      expect(count).toBe(0);
    });

    it("creates LeaveRequest in pending status for active employee", async () => {
      const activeEmp = await Employee.create({
        tenantId: T_MAIN,
        employeeCode: `EMP-ACT-${randomUUID().slice(0, 4)}`,
        firstName: "Sunita",
        lastName: "Sharma",
        email: "sunita@sharma.test",
        phone: "+919999900022",
        dateOfJoining: new Date("2024-01-01"),
        name: "Sunita Sharma",
        status: "active",
      });

      const { outcome } = await runBrainProposal([
        {
          tool: "create_leave_request",
          args: { employeeId: String(activeEmp._id), leaveType: "casual", startDate: "2026-11-20", endDate: "2026-11-22", reason: "Family celebration" },
          summary: 'Submit leave request for "Sunita Sharma"',
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 1 step completed and verified");

      const lr = await LeaveRequest.findOne({ tenantId: T_MAIN, employeeId: activeEmp._id }).lean<any>();
      expect(lr).toBeDefined();
      expect(lr.status).toBe("pending");
      expect(lr.leaveType).toBe("casual");
    });
  });

  describe("Workflow F: Manufacturing (Production Order Scoping & Attributes)", () => {
    it("rejects production order with invalid product ID in precheck", async () => {
      const nonExistentId = new mongoose.Types.ObjectId().toString();

      const { outcome } = await runBrainProposal([
        {
          tool: "create_production_order",
          args: { productId: nonExistentId, quantity: 50 },
          summary: "Create production order for ghost product",
        },
      ]);

      expect(outcome.ranAny).toBe(false);
      expect(outcome.message).toContain("Product not found in your workspace");
    });

    it("creates ManufacturingOrder in demand_forecast stage with matching quantity", async () => {
      const product = await Product.create({
        tenantId: T_MAIN,
        header: { name: "Electric Gearbox 24V" },
        tab_general_information: { type: "consu" },
        sku: "E-GEAR-24V",
        createdBy: new mongoose.Types.ObjectId(USER_ID),
      });

      const { outcome } = await runBrainProposal([
        {
          tool: "create_production_order",
          args: { productId: String(product._id), quantity: 15, scheduledDate: "2026-11-30" },
          summary: 'Create production order for "Electric Gearbox 24V"',
        },
      ]);

      expect(outcome.ranAny).toBe(true);
      expect(outcome.message).toContain("All 1 step completed and verified");

      const mo = await ManufacturingOrder.findOne({ tenantId: T_MAIN, "header.productId": product._id }).lean<any>();
      expect(mo).toBeDefined();
      expect(mo.productionStatus).toBe("demand_forecast");
      expect(Number(mo.header?.quantity)).toBe(15);
    });
  });
});
