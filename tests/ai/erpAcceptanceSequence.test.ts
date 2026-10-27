import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from "vitest";

const commandAuth = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: commandAuth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));

import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import Organization from "@/models/admin/Organization";
import { seedPlans } from "@/lib/platform/entitlements/planCatalog";
import { invalidateEntitlementsCache } from "@/lib/platform/entitlements/resolve";
import ChatHistory from "@/models/ai/ChatHistory";
import { tryErpAssistant, safeErpError } from "@/lib/ai/erpAssistant";
import { CommandActionError } from "@/lib/ai/commandActions";
import { buildPostedJournalReport } from "@/lib/accounting/reports";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_acceptance_${randomUUID().replaceAll("-", "")}`;

const tenantId = `acc-${randomUUID()}`;
const adminUserId = new mongoose.Types.ObjectId().toString();
const salesUserId = new mongoose.Types.ObjectId().toString();

const adminBase = { tenantId, userId: adminUserId, role: "admin", module: "admin" as const };
const salesBase = { tenantId, userId: salesUserId, role: "sales", module: "sales" as const };

let activeConvId: string;
const askAdmin = (text: string, convId = activeConvId, reqId = randomUUID()) =>
  tryErpAssistant({ ...adminBase, conversationId: convId, text, requestId: reqId });
const askSales = (text: string, convId = activeConvId, reqId = randomUUID()) =>
  tryErpAssistant({ ...salesBase, conversationId: convId, text, requestId: reqId });

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([
    Customer.init(),
    Product.init(),
    SalesInvoice.init(),
    SalesQuotation.init(),
    SaleOrder.init(),
    User.init(),
    Account.init(),
    JournalEntry.init(),
    ChatHistory.init(),
    AiCommandProposal.init(),
    CrmAuditLog.init(),
  ]);

  await seedPlans();
  await Organization.create({
    name: "Aupulens Acceptance Org",
    subdomain: tenantId,
    ownerUserId: adminUserId,
    tier: "enterprise",
    subscriptionStatus: "active",
  });
  invalidateEntitlementsCache(tenantId);

  // Seed Users
  await User.create([
    {
      _id: adminUserId,
      tenantId,
      name: "Super Admin",
      email: "admin@aupulens.test",
      phone: "9876543210",
      role: "admin",
      userRole: "admin",
      password: "hashed_dummy_password",
    },
    {
      _id: salesUserId,
      tenantId,
      name: "Sales User",
      email: "sales@aupulens.test",
      phone: "9876543211",
      role: "sales",
      userRole: "sales-executive",
      password: "hashed_dummy_password",
    },
    {
      tenantId,
      name: "Kishore Kumar",
      email: "kishore@aupulens.test",
      phone: "9876543212",
      role: "sales",
      userRole: "sales-manager",
      password: "hashed_dummy_password",
    },
  ]);

  const fixtureCustomer = await Customer.create({
    tenantId,
    createdBy: adminUserId,
    header: { name: "Acme Enterprises", displayName: "Acme Enterprises" },
  });

  // Seed Invoices: 39 Overdue, 15 Paid, 287 Drafts = 341 Invoices Total (Exact Match to BUG-001 scenario)
  const baseDate = new Date("2026-09-01T00:00:00+05:30");
  const overdueDueDate = new Date("2026-09-20T00:00:00+05:30");
  const futureDueDate = new Date("2026-12-31T00:00:00+05:30");

  const overdueInvoices = Array.from({ length: 39 }, (_, i) => ({
    tenantId,
    customerId: fixtureCustomer._id,
    number: `INV-OD-${String(i + 1).padStart(3, "0")}`,
    totalAmount: 5000 + i * 100,
    taxableAmount: 5000 + i * 100,
    status: "overdue",
    invoiceDate: baseDate,
    dueDate: overdueDueDate,
    payments: [],
    markedFullyPaid: false,
  }));

  const paidInvoices = Array.from({ length: 15 }, (_, i) => ({
    tenantId,
    customerId: fixtureCustomer._id,
    number: `INV-PAID-${String(i + 1).padStart(3, "0")}`,
    totalAmount: 10000,
    taxableAmount: 10000,
    status: "paid",
    invoiceDate: baseDate,
    dueDate: overdueDueDate,
    payments: [{ amount: 10000, date: baseDate, mode: "Bank" }],
    markedFullyPaid: true,
  }));

  const draftInvoices = Array.from({ length: 287 }, (_, i) => ({
    tenantId,
    customerId: fixtureCustomer._id,
    number: `INV-DRAFT-${String(i + 1).padStart(3, "0")}`,
    totalAmount: 2000,
    taxableAmount: 2000,
    status: "draft",
    invoiceDate: baseDate,
    dueDate: futureDueDate,
    payments: [],
    markedFullyPaid: false,
  }));

  await SalesInvoice.insertMany([...overdueInvoices, ...paidInvoices, ...draftInvoices]);

  // Seed Products (11 items for inventory test, matching BUG-001 observed symptom)
  await Product.insertMany(
    Array.from({ length: 11 }, (_, i) => ({
      tenantId,
      createdBy: adminUserId,
      header: { name: `Inventory Item ${i + 1}`, sale_ok: true },
      tab_general_information: { type: "consu", list_price: 1500 + i * 200, gstRate: 18 },
    }))
  );
});

beforeEach(() => {
  activeConvId = randomUUID();
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
});

describe("Aupulens ERP AI Assistant — Full-System Acceptance Test Suite", () => {
  // =========================================================================
  // TEST A: Conversation Continuity & Entity Resolution (BUG-001)
  // =========================================================================
  describe("Test A: Conversation continuity & entity resolution (BUG-001)", () => {
    it("inherits invoice domain on follow-up question 'total how many we have?'", async () => {
      // 1. Initial query: Overdue invoices count
      const res1 = await askAdmin("how many invoices are overdue?");
      expect(res1?.handled).toBe(true);
      expect(res1?.message).toBe("39 overdue invoice records.");
      expect(res1?.structured).toMatchObject({
        type: "count",
        entity: "invoice",
        status: "overdue",
        count: 39,
      });

      // 2. Follow-up query: "total how many we have?"
      // MUST NOT switch to inventory (11 items). Must return authoritative 341 total invoices!
      const res2 = await askAdmin("total how many we have?");
      expect(res2?.handled).toBe(true);
      expect(res2?.message).toBe("341 invoice records (all statuses).");
      expect(res2?.structured).toMatchObject({
        type: "count",
        entity: "invoice",
        count: 341,
      });
      expect(await SalesInvoice.countDocuments({ tenantId })).toBe(341);
      expect(res2?.message).not.toContain("item");
      expect(res2?.message).not.toContain("11");

      // 3. Follow-up status query: "how many are paid?"
      const res3 = await askAdmin("how many are paid?");
      expect(res3?.handled).toBe(true);
      expect(res3?.message).toBe("15 paid invoice records.");
      expect(res3?.structured).toMatchObject({
        type: "count",
        entity: "invoice",
        status: "paid",
        count: 15,
      });

      // 4. Follow-up list query: "show those"
      const res4 = await askAdmin("show those");
      expect(res4?.handled).toBe(true);
      expect(res4?.structured?.type).toBe("record_list");
      if (res4?.structured?.type === "record_list") {
        expect(res4.structured.entity).toBe("invoice");
        expect(res4.structured.records.length).toBeGreaterThan(0);
        expect(res4.structured.records[0].status).toBe("paid");
      }

      // 5. Explicitly asking about inventory switches context to inventory/product
      const res5 = await askAdmin("how many products do we have in inventory?");
      expect(res5?.handled).toBe(true);
      expect(res5?.message).toBe("11 product records.");
      expect(res5?.structured).toMatchObject({
        type: "count",
        entity: "product",
        count: 11,
      });

      // 6. Starting a fresh conversation does NOT inherit prior invoice context
      const freshConvId = randomUUID();
      const res6 = await askAdmin("total how many we have?", freshConvId);
      // Without prior context it must ask, not return null (null fell through to the generic LLM, which answered with inventory stats).
      expect(res6?.handled).toBe(true);
      expect(res6?.message).toContain("Which records should I count");
      expect(res6?.message).not.toMatch(/\d/);
      const freshChat: any = await ChatHistory.findOne({ tenantId, conversationId: freshConvId }).lean();
      expect(freshChat?.lastErpQuery).toBeUndefined();
    });

    it("answers the client's exact follow-up phrasing from the database, in the same scope", async () => {
      const conv = randomUUID();
      const overdue = await askAdmin("How many invoices are overdue?", conv);
      expect(overdue?.structured).toMatchObject({ type: "count", entity: "invoice", status: "overdue" });
      const total = await askAdmin("Total how many do we have?", conv);
      const expected = await SalesInvoice.countDocuments({ tenantId });
      expect(total?.structured).toMatchObject({ type: "count", entity: "invoice", count: expected });
      expect((total?.structured as any)?.status).toBeUndefined();
      expect(total?.message).toBe(`${expected} invoice records (all statuses).`);
      // Context survives further turns: the stored subject is still invoices.
      const chat: any = await ChatHistory.findOne({ tenantId, conversationId: conv }).lean();
      expect(chat.lastErpQuery).toMatchObject({ entity: "invoice", operation: "count" });
      expect(chat.lastErpQuery.status).toBeUndefined();
      const paid = await askAdmin("how many are paid?", conv);
      expect(paid?.structured).toMatchObject({ entity: "invoice", status: "paid", count: await SalesInvoice.countDocuments({ tenantId, status: "paid" }) });
    });

    it("does not answer a different subject with the previous record type", async () => {
      const conv = randomUUID();
      await askAdmin("how many invoices are overdue?", conv);
      const res = await askAdmin("how many employees do we have?", conv);
      expect(res).toBeNull(); // Not an invoice count; left to the non-sales handlers.
    });

    it("keeps sales-role context when the sidebar saved the conversation first", async () => {
      const { POST } = await import("@/app/api/admin/chat-history/route");
      commandAuth.mockResolvedValue({ user: { id: salesUserId, tenantId, role: "sales" } });
      const conv = randomUUID();
      const save = await POST(new Request("http://test/api/admin/chat-history", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: conv, title: "hi", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello" }] }),
      }) as any);
      expect(save.status).toBe(200);
      const first = await askSales("how many invoices are overdue?", conv);
      expect(first?.structured).toMatchObject({ entity: "invoice", status: "overdue" });
      const total = await askSales("total how many do we have?", conv);
      expect(total?.structured).toMatchObject({ entity: "invoice", count: await SalesInvoice.countDocuments({ tenantId }) });
      expect(await ChatHistory.countDocuments({ tenantId, conversationId: conv })).toBe(1);
    });

    it("enforces tenant boundary on contextual count queries", async () => {
      const otherTenant = `other-${randomUUID()}`;
      await Organization.create({
        name: "Other Org",
        subdomain: otherTenant,
        ownerUserId: new mongoose.Types.ObjectId().toString(),
        tier: "enterprise",
        subscriptionStatus: "active",
      });
      invalidateEntitlementsCache(otherTenant);

      const otherCustomer = await Customer.create({
        tenantId: otherTenant,
        createdBy: adminUserId,
        header: { name: "Other Client", displayName: "Other Client" },
      });

      // Other tenant has 2 invoices
      await SalesInvoice.insertMany([
        {
          tenantId: otherTenant,
          customerId: otherCustomer._id,
          number: "INV-OTHER-1",
          totalAmount: 1000,
          taxableAmount: 1000,
          status: "overdue",
          invoiceDate: new Date(),
          dueDate: new Date("2020-01-01"),
        },
        {
          tenantId: otherTenant,
          customerId: otherCustomer._id,
          number: "INV-OTHER-2",
          totalAmount: 2000,
          taxableAmount: 2000,
          status: "paid",
          invoiceDate: new Date(),
          dueDate: new Date("2020-01-01"),
        },
      ]);

      const otherConv = randomUUID();
      const otherRes1 = await tryErpAssistant({
        text: "how many invoices are overdue?",
        tenantId: otherTenant,
        userId: adminUserId,
        role: "admin",
        module: "admin",
        conversationId: otherConv,
      });
      expect(otherRes1?.message).toBe("1 overdue invoice record.");

      const otherRes2 = await tryErpAssistant({
        text: "total how many we have?",
        tenantId: otherTenant,
        userId: adminUserId,
        role: "admin",
        module: "admin",
        conversationId: otherConv,
      });
      // Main tenant still has 341 invoices (and its context is isolated)
      const mainConv = randomUUID();
      const mainRes1 = await askAdmin("how many invoices are overdue?", mainConv);
      expect(mainRes1?.message).toBe("39 overdue invoice records.");

      const mainRes2 = await askAdmin("total how many we have?", mainConv);
      expect(mainRes2?.message).toBe("341 invoice records (all statuses).");
    });
  });

  // =========================================================================
  // TEST B: Financial Analysis & Truthful Profit/Loss Reporting (BUG-002)
  // =========================================================================
  describe("Test B: Financial analysis falls back to generic instructions (BUG-002)", () => {
    it("reports truthful missing-expense limitation when revenue exists but expenses are not posted", async () => {
      // In our setup so far, issued sales invoices exist (15 paid + 39 overdue), but NO JournalEntries exist.
      const res = await askAdmin("analyse the overall modules and tell me the company is in profit or loss");
      expect(res?.handled).toBe(true);
      expect(res?.message).toContain("A reliable net profit or loss figure cannot yet be calculated");
      expect(res?.message).toContain("expense data is unavailable");
      expect(res?.message).toContain("Sales revenue cannot be substituted for profit");
      expect(res?.structured?.type).toBe("profit_loss");
      if (res?.structured?.type === "profit_loss") {
        expect(res.structured.status).toBe("incomplete_data");
        expect(res.structured.isProfitable).toBe(false);
        expect(res.structured.expenses).toBe(0);
        expect(res.structured.revenue).toBeGreaterThan(0);
      }
    });

    it("calculates exact, verified net profit when authoritative journal entries are posted", async () => {
      // Post authoritative Journal Entries:
      // Income: ₹2,00,000 (Cr)
      // Expense: ₹75,000 (Dr)
      // Net Profit: ₹1,25,000
      const incomeAcc = await Account.create({
        tenantId,
        code: "4001",
        name: "Sales Revenue",
        account_type: "income",
        internal_group: "income",
        normal_balance: "credit",
      });
      const expenseAcc = await Account.create({
        tenantId,
        code: "5001",
        name: "Office Rent Expense",
        account_type: "expense",
        internal_group: "expense",
        normal_balance: "debit",
      });
      const bankAcc = await Account.create({
        tenantId,
        code: "1001",
        name: "Main Operating Bank",
        account_type: "asset_cash",
        internal_group: "asset",
        normal_balance: "debit",
      });

      const incomeAccountId = incomeAcc._id;
      const expenseAccountId = expenseAcc._id;
      const bankAccountId = bankAcc._id;

      await JournalEntry.create([
        {
          tenantId,
          header: {
            name: "JV-INC-001",
            date: new Date("2026-10-01"),
            ref: "Sales Revenue Posting",
            journalType: "sale",
          },
          lineIds: [
            {
              accountId: bankAccountId,
              debit: 200000,
              credit: 0,
              label: "Bank Receipt",
              __accountGroup: "asset",
            },
            {
              accountId: incomeAccountId,
              debit: 0,
              credit: 200000,
              label: "Sales Revenue",
              __accountGroup: "income",
            },
          ],
          totals: { currencyId: "INR", amountUntaxed: 200000, amountTax: 0, amountTotal: 200000 },
          status: DOCUMENT_STATUS.POSTED,
          createdBy: adminUserId,
        },
        {
          tenantId,
          header: {
            name: "JV-EXP-001",
            date: new Date("2026-10-05"),
            ref: "Operating Rent & Utilities",
            journalType: "purchase",
          },
          lineIds: [
            {
              accountId: expenseAccountId,
              debit: 75000,
              credit: 0,
              label: "Office Rent",
              __accountGroup: "expense",
            },
            {
              accountId: bankAccountId,
              debit: 0,
              credit: 75000,
              label: "Bank Payment",
              __accountGroup: "asset",
            },
          ],
          totals: { currencyId: "INR", amountUntaxed: 75000, amountTax: 0, amountTotal: 75000 },
          status: DOCUMENT_STATUS.POSTED,
          createdBy: adminUserId,
        },
      ]);

      // Verify report directly
      const report = await buildPostedJournalReport({ tenantId });
      expect(report.income.total).toBe(200000);
      expect(report.expense.total).toBe(75000);
      expect(report.totals.balanced).toBe(true);

      // Now ask AI Assistant
      const res = await askAdmin("analyse the overall modules and tell me the company is in profit or loss");
      expect(res?.handled).toBe(true);
      expect(res?.message).toContain("In Profit");
      expect(res?.message).toContain("₹2,00,000");
      expect(res?.message).toContain("₹75,000");
      expect(res?.message).toContain("₹1,25,000");

      expect(res?.structured?.type).toBe("profit_loss");
      if (res?.structured?.type === "profit_loss") {
        expect(res.structured.status).toBe("profitable");
        expect(res.structured.isProfitable).toBe(true);
        expect(res.structured.revenue).toBe(200000);
        expect(res.structured.expenses).toBe(75000);
        expect(res.structured.netProfit).toBe(125000);
        expect(res.structured.basis).toBe("posted_journal_entries");
      }
    });

    it("rejects unauthorized users from financial P&L analysis", async () => {
      // User with 'sales' role lacks permission to query company P&L
      await expect(askSales("analyse the overall modules and tell me the company is in profit or loss")).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
    });
  });

  // =========================================================================
  // TEST C: Multi-Turn Customer Creation Draft State (BUG-003)
  // =========================================================================
  describe("Test C: Multi-turn customer creation loses draft state (BUG-003)", () => {
    it("preserves draft across multiple turns, validates inputs, and saves idempotently", async () => {
      const convId = randomUUID();

      // Step 1: User begins with name
      const turn1 = await askAdmin("create an customer names kishore", convId);
      expect(turn1?.handled).toBe(true);
      expect(turn1?.message).toContain("Customer draft — not saved");
      expect(turn1?.message).toContain("Name: kishore");
      expect(turn1?.structured?.type).toBe("customer_proposal");
      if (turn1?.structured?.type === "customer_proposal") {
        expect(turn1.structured.name).toBe("kishore");
        expect(turn1.structured.status).toBe("proposed");
        expect(turn1.structured.missingFields).toContain("type");
      }

      // Step 2: User provides full name update
      const turn2 = await askAdmin("kishore k", convId);
      expect(turn2?.handled).toBe(true);
      expect(turn2?.message).toContain("Name: kishore k");
      if (turn2?.structured?.type === "customer_proposal") {
        expect(turn2.structured.name).toBe("kishore k");
      }

      // Step 3: User provides customer type
      const turn3 = await askAdmin("individual", convId);
      expect(turn3?.handled).toBe(true);
      expect(turn3?.message).toContain("Name: kishore k");
      expect(turn3?.message).toContain("Type: Individual");
      if (turn3?.structured?.type === "customer_proposal") {
        expect(turn3.structured.name).toBe("kishore k");
        expect(turn3.structured.isCompany).toBe(false);
      }

      // Step 4: User provides phone number
      const turn4 = await askAdmin("123456788", convId);
      expect(turn4?.handled).toBe(true);
      expect(turn4?.message).toContain("Name: kishore k");
      expect(turn4?.message).toContain("Type: Individual");
      expect(turn4?.message).toContain("Phone: 123456788");
      if (turn4?.structured?.type === "customer_proposal") {
        expect(turn4.structured.phone).toBe("123456788");
        expect(turn4.structured.missingFields?.length).toBe(0);
      }

      // Step 5: User corrects email
      const turn5 = await askAdmin("email is kishore@example.com", convId);
      expect(turn5?.handled).toBe(true);
      expect(turn5?.message).toContain("Email: kishore@example.com");
      expect(turn5?.message).toContain("Phone: 123456788");
      expect(turn5?.message).toContain("Type: Individual");
      expect(turn5?.message).toContain("Name: kishore k");

      // Verify no customer has been written to MongoDB yet
      const preCheck = await Customer.findOne({ tenantId, "header.name": "kishore k" });
      expect(preCheck).toBeNull();

      // Step 6: User confirms customer creation
      const turn6 = await askAdmin("confirm customer", convId);
      expect(turn6?.handled).toBe(true);
      expect(turn6?.message).toContain('Saved customer "kishore k" (Individual)');
      expect(turn6?.structured?.type).toBe("customer_saved");

      // Verify customer is persisted in database
      const persisted = await Customer.findOne({ tenantId, "header.name": "kishore k" });
      expect(persisted).not.toBeNull();
      expect(persisted?.header?.is_company).toBe(false);
      expect(persisted?.contact_details?.phone).toBe("123456788");
      expect(persisted?.contact_details?.email).toBe("kishore@example.com");

      // Verify audit log entry
      const audit = await CrmAuditLog.findOne({
        tenantId,
        record_type: "Customer",
        record_id: persisted?._id,
      });
      expect(audit).not.toBeNull();
      expect(audit?.action).toBe("created");

      // Step 7: Retry confirmation does NOT create a duplicate customer
      const custCountBefore = await Customer.countDocuments({ tenantId, "header.name": "kishore k" });
      expect(custCountBefore).toBe(1);

      await expect(askAdmin("confirm customer", convId)).rejects.toMatchObject({
        code: "MISSING_FIELD",
        message: expect.stringContaining("Please prepare a customer draft in this conversation first"),
      });
      const custCountAfter = await Customer.countDocuments({ tenantId, "header.name": "kishore k" });
      expect(custCountAfter).toBe(1);
    });

    it("rejects invalid phone and allows cancellation without side effects", async () => {
      const convId = randomUUID();

      // Start draft
      await askAdmin("create customer Ramesh", convId);

      // Attempt invalid phone
      await expect(askAdmin("phone is 123", convId)).rejects.toMatchObject({
        code: "BUSINESS_RULE",
      });

      // Cancel draft
      const cancelRes = await askAdmin("cancel customer", convId);
      expect(cancelRes?.message).toContain("Customer draft cancelled");

      // Verify no customer in DB
      const ramesh = await Customer.findOne({ tenantId, "header.name": "Ramesh" });
      expect(ramesh).toBeNull();
    });
  });

  // =========================================================================
  // TEST D: Role Change Requests & Action Execution (BUG-004)
  // =========================================================================
  describe("Test D: Role-change requests provide instructions instead of executing actions (BUG-004)", () => {
    it("proposes role change, requires confirmation, executes safely and audits the change", async () => {
      const targetUser = await User.findOne({ tenantId, email: "kishore@aupulens.test" });
      expect(targetUser).not.toBeNull();
      expect(targetUser?.userRole).toBe("sales-manager");

      const convId = randomUUID();

      // Step 1: User requests role change
      const req = await askAdmin("in user kishore, change the sales manager role to admin", convId);
      expect(req?.handled).toBe(true);
      expect(req?.message).toContain("Change role for user");
      expect(req?.message).toContain("Sales Manager to Admin");
      expect(req?.message).toContain("Explicit confirmation is required");
      expect(req?.structured?.type).toBe("role_change_proposal");

      if (req?.structured?.type === "role_change_proposal") {
        expect(req.structured.userName).toBe("Kishore Kumar");
        expect(req.structured.currentRoleLabel).toBe("Sales Manager");
        expect(req.structured.proposedRoleLabel).toBe("Admin");
        expect(req.structured.status).toBe("proposed");
      }

      // Verify user in DB is STILL sales-manager before confirmation
      const unconfirmedUser = await User.findById(targetUser?._id);
      expect(unconfirmedUser?.userRole).toBe("sales-manager");
      expect(unconfirmedUser?.role).toBe("sales");

      // Step 2: Confirm role change
      const confirmRes = await askAdmin("confirm role change", convId);
      expect(confirmRes?.handled).toBe(true);
      expect(confirmRes?.message).toContain('Successfully updated role for user "Kishore Kumar" to Admin');
      expect(confirmRes?.structured?.type).toBe("role_changed");

      // Verify persisted change in MongoDB
      const updatedUser = await User.findById(targetUser?._id);
      expect(updatedUser?.role).toBe("admin");
      expect(updatedUser?.userRole).toBe("admin");

      // Verify audit log record
      const audit = await CrmAuditLog.findOne({
        tenantId,
        record_type: "User",
        record_id: targetUser?._id,
        action: "updated",
      });
      expect(audit).not.toBeNull();
      expect(audit?.new_value?.toLowerCase()).toContain("admin");

      // Step 3: Re-executing confirmation does not cause duplicate side-effects
      await expect(askAdmin("confirm role change", convId)).rejects.toMatchObject({
        code: "MISSING_FIELD",
        message: expect.stringContaining("No pending role change proposal found in this conversation"),
      });
    });

    it("rejects non-admin users from changing roles", async () => {
      await expect(
        askSales("in user kishore, change the sales manager role to admin")
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
    });

    it("requires disambiguation when multiple users match the same name", async () => {
      // Create duplicate user named Kishore
      await User.create({
        tenantId,
        name: "Kishore Sharma",
        email: "kishore.sharma@aupulens.test",
        phone: "9876543213",
        role: "finance",
        userRole: "finance-manager",
        password: "hashed_dummy_password",
      });

      await expect(
        askAdmin("in user kishore, change the sales manager role to admin")
      ).rejects.toThrow(/Multiple users match "kishore"/);
    });

    it("rejects invalid role names with a helpful message", async () => {
      await expect(
        askAdmin("in user Kishore Kumar, change role to Chief Wizard Officer")
      ).rejects.toThrow(/is not a recognized role/);
    });
  });

  // =========================================================================
  // Client phrasings and failure paths (Scenarios B–E)
  // =========================================================================
  describe("Client phrasings, failure handling and finance access", () => {
    it("C: keeps a customer draft across the client's separate messages and saves only on confirm", async () => {
      const conv = randomUUID();
      const t1 = await askAdmin("I want to create a customer", conv);
      expect(t1?.message).toContain("Customer draft — not saved");
      expect(t1?.message).toContain("Missing details");
      await askAdmin("Kishore Kannan", conv);
      await askAdmin("customer type is individual", conv);
      const t4 = await askAdmin("phone number is 9876543210", conv);
      expect(t4?.message).toContain("Name: Kishore Kannan");
      expect(t4?.message).toContain("Type: Individual");
      expect(t4?.message).toContain("Phone: 9876543210");
      expect(t4?.message).toContain("Customer draft — not saved");
      expect(await Customer.findOne({ tenantId, "header.name": "Kishore Kannan" })).toBeNull();
      const saved = await askAdmin("confirm", conv);
      expect(saved?.structured?.type).toBe("customer_saved");
      const persisted: any = await Customer.findOne({ tenantId, "header.name": "Kishore Kannan" }).lean();
      expect(persisted?.contact_details?.phone).toBe("9876543210");
      expect(persisted?.header?.is_company).toBe(false);
    });

    it("D: proposes the client's natural role-change phrasing, confirms, verifies and audits", async () => {
      const meera = await User.create({ tenantId, name: "Meera Nair", email: "meera@aupulens.test", phone: "9876500001", role: "sales", userRole: "sales-manager", password: "hashed_dummy_password" });
      const conv = randomUUID();
      // A wrong "from" role is reported instead of proposing an overwrite.
      await expect(askAdmin("change Meera Nair from HR Manager to Admin", conv)).rejects.toThrow(/currently has the role Sales Manager, not HR Manager/);
      const proposal = await askAdmin("change Meera Nair's role from Sales Manager to Admin", conv);
      expect(proposal?.structured).toMatchObject({ type: "role_change_proposal", userName: "Meera Nair", currentRoleLabel: "Sales Manager", proposedRoleLabel: "Admin" });
      expect((await User.findById(meera._id).lean())?.userRole).toBe("sales-manager");
      const done = await askAdmin("confirm role change", conv);
      expect(done?.message).toContain('Successfully updated role for user "Meera Nair" to Admin');
      expect((await User.findById(meera._id).lean())?.userRole).toBe("admin");
      expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: meera._id, new_value: "admin" })).toBe(1);
    });

    it("E: a failed role write is reported as not applied, leaves no audit, and can be retried once", async () => {
      const ravi = await User.create({ tenantId, name: "Ravi Iyer", email: "ravi@aupulens.test", phone: "9876500002", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" });
      const conv = randomUUID();
      await askAdmin("promote Ravi Iyer to sales manager", conv);
      const save = vi.spyOn(User.prototype, "save").mockRejectedValueOnce(new Error("write failed"));
      await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("NOT applied") });
      save.mockRestore();
      expect((await User.findById(ravi._id).lean())?.userRole).toBe("sales-executive");
      expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: ravi._id })).toBe(0);
      const retry = await askAdmin("confirm role change", conv);
      expect(retry?.structured?.type).toBe("role_changed");
      expect((await User.findById(ravi._id).lean())?.userRole).toBe("sales-manager");
      expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: ravi._id })).toBe(1);
      // Retry after success does not execute twice.
      await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: "MISSING_FIELD" });
      expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: ravi._id })).toBe(1);
    });

    it("E: action rejections reach the user with their real reason, not a generic error", () => {
      const failure = safeErpError(new CommandActionError('Multiple users match "kishore": …'), "req-1");
      expect(failure.status).toBe(400);
      expect(failure.body.message).toContain("Multiple users match");
    });

    it("B: reports period, COGS, and trial balance from the posted ledger", async () => {
      const cogsAcc = await Account.create({ tenantId, code: "5101", name: "Cost of Goods Sold", account_type: "expense_direct_cost", internal_group: "expense", normal_balance: "debit" });
      const bank: any = await Account.findOne({ tenantId, code: "1001" }).lean();
      await JournalEntry.create({
        tenantId, header: { name: "JV-COGS-001", date: new Date(), ref: "COGS", journalType: "purchase" },
        lineIds: [{ accountId: cogsAcc._id, debit: 30000, credit: 0 }, { accountId: bank._id, debit: 0, credit: 30000 }],
        totals: { currencyId: "INR", amountUntaxed: 30000, amountTax: 0, amountTotal: 30000 }, status: DOCUMENT_STATUS.POSTED, createdBy: adminUserId,
      });
      const report = await buildPostedJournalReport({ tenantId });
      const res = await askAdmin("are we in profit or loss?");
      expect(res?.message).toContain("all posted entries to date");
      expect(res?.message).toContain("Cost of goods sold: ₹30,000");
      expect(res?.message).toContain(`Gross profit: ₹${(report.income.total - 30000).toLocaleString("en-IN")}`);
      expect(res?.message).toContain("Trial balance verification: Balanced");
      expect(res?.structured).toMatchObject({ type: "profit_loss", costOfGoodsSold: 30000, trialBalanceBalanced: true, netProfit: report.income.total - report.expense.total });
      const year = await askAdmin("profit and loss this year");
      expect(year?.message).toContain(`${new Date().getUTCFullYear()} to date`);
      expect((year?.structured as any)?.period?.from).toBeDefined();
    });

    it("B: income without posted expenses is never reported as profit", async () => {
      const t = `pl-${randomUUID()}`;
      await Organization.create({ name: "Income Only", subdomain: t, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active" });
      invalidateEntitlementsCache(t);
      const inc = await Account.create({ tenantId: t, code: "4001", name: "Sales", account_type: "income", internal_group: "income", normal_balance: "credit" });
      const bank = await Account.create({ tenantId: t, code: "1001", name: "Bank", account_type: "asset_cash", internal_group: "asset", normal_balance: "debit" });
      await JournalEntry.create({
        tenantId: t, header: { name: "JV-1", date: new Date(), ref: "Sale", journalType: "sale" },
        lineIds: [{ accountId: bank._id, debit: 50000, credit: 0 }, { accountId: inc._id, debit: 0, credit: 50000 }],
        totals: { currencyId: "INR", amountUntaxed: 50000, amountTax: 0, amountTotal: 50000 }, status: DOCUMENT_STATUS.POSTED, createdBy: adminUserId,
      });
      const res = await tryErpAssistant({ tenantId: t, userId: adminUserId, role: "admin", module: "admin", conversationId: randomUUID(), text: "is the company in profit or loss?", requestId: randomUUID() });
      expect(res?.message).toContain("cannot be confirmed");
      expect(res?.message).toContain("No expenses have been posted");
      expect(res?.message).not.toMatch(/Net profit/);
      expect(res?.structured).toMatchObject({ type: "profit_loss", status: "incomplete_data", netProfit: 0, isProfitable: false });
    });

    it("B/E: finance role gets the ledger answer; a disabled finance module is denied", async () => {
      const financeUserId = new mongoose.Types.ObjectId().toString();
      const fin = await tryErpAssistant({ tenantId, userId: financeUserId, role: "finance", module: "finance", conversationId: randomUUID(), text: "are we profitable?", requestId: randomUUID() });
      expect(fin?.structured?.type).toBe("profit_loss");
      const t = `nofin-${randomUUID()}`;
      await Organization.create({ name: "No Finance", subdomain: t, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active", settings: { enabledModules: ["sales"] } });
      invalidateEntitlementsCache(t);
      await expect(tryErpAssistant({ tenantId: t, userId: adminUserId, role: "admin", module: "admin", conversationId: randomUUID(), text: "are we in profit or loss?", requestId: randomUUID() }))
        .rejects.toMatchObject({ code: "PERMISSION_DENIED", message: expect.stringContaining("not enabled") });
    });
  });
});

describe("Remaining fixes: topic changes, uncertain outcomes, module gates, IST periods", () => {
  it("A: an old subject is not reused after the conversation moves to another topic", async () => {
    const conv = randomUUID();
    await askAdmin("how many invoices are overdue?", conv);
    expect(await askAdmin("how many employees do we have?", conv)).toBeNull(); // handled elsewhere
    const res = await askAdmin("total how many do we have?", conv);
    expect(res?.message).toContain("Which records should I count");
    const conv2 = randomUUID();
    await askAdmin("how many invoices are overdue?", conv2);
    await askAdmin("what is my organization name?", conv2); // a non-query ERP answer also changes the subject
    expect((await askAdmin("how many are paid?", conv2))?.message).toContain("Which records should I count");
    expect(((await ChatHistory.findOne({ tenantId, conversationId: conv2 }).lean()) as any)?.lastErpQuery).toBeUndefined();
  });

  it("E: when the outcome is uncertain the assistant claims neither success nor failure and never re-runs it", async () => {
    const anu = await User.create({ tenantId, name: "Anu Menon", email: "anu@aupulens.test", phone: "9876500003", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" });
    const conv = randomUUID();
    await askAdmin("promote Anu Menon to sales manager", conv);
    const audit = vi.spyOn(CrmAuditLog, "create").mockRejectedValueOnce(new Error("audit store down"));
    const err: any = await askAdmin("confirm role change", conv).catch(e => e);
    audit.mockRestore();
    expect(err.code).toBe("ACTION_UNCERTAIN");
    expect(err.message).toContain("could not be fully confirmed");
    expect(err.message).toContain("audit record could not be written");
    expect(err.message).not.toMatch(/Successfully|NOT applied/);
    expect((await User.findById(anu._id).lean())?.userRole).toBe("sales-manager"); // it did persist
    await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: "BUSINESS_RULE" }); // locked: no re-run
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: anu._id })).toBe(0);
  });

  it("E: a disabled Sales module blocks record queries and customer drafts", async () => {
    const t = `nosales-${randomUUID()}`;
    await Organization.create({ name: "No Sales", subdomain: t, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active", settings: { enabledModules: ["finance"] } });
    invalidateEntitlementsCache(t);
    const ask = (text: string) => tryErpAssistant({ tenantId: t, userId: adminUserId, role: "admin", module: "admin", conversationId: randomUUID(), text, requestId: randomUUID() });
    await expect(ask("how many invoices are overdue?")).rejects.toMatchObject({ code: "PERMISSION_DENIED", message: expect.stringContaining("not enabled") });
    await expect(ask("create a customer named Test Co")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("B: 'last month' uses IST day boundaries for ledger entries and the invoice fallback", async () => {
    const now = new Date();
    const ist = new Date(now.getTime() + 330 * 60000);
    const thisMonthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60000); // 00:00 IST on the 1st
    const lastDay2330 = new Date(thisMonthStart.getTime() - 30 * 60000); // 23:30 IST, last day of last month
    const firstDay0030 = new Date(thisMonthStart.getTime() + 30 * 60000); // 00:30 IST, this month
    const t = `ist-${randomUUID()}`;
    await Organization.create({ name: "IST Org", subdomain: t, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active" });
    invalidateEntitlementsCache(t);
    const [inc, exp, bank] = await Account.create([
      { tenantId: t, code: "4001", name: "Sales", account_type: "income", internal_group: "income", normal_balance: "credit" },
      { tenantId: t, code: "5001", name: "Rent", account_type: "expense", internal_group: "expense", normal_balance: "debit" },
      { tenantId: t, code: "1001", name: "Bank", account_type: "asset_cash", internal_group: "asset", normal_balance: "debit" },
    ]);
    const je = (name: string, date: Date, debit: any, credit: any, amount: number) => ({
      tenantId: t, header: { name, date, ref: name, journalType: "general" }, status: DOCUMENT_STATUS.POSTED, createdBy: adminUserId,
      lineIds: [{ accountId: debit._id, debit: amount, credit: 0 }, { accountId: credit._id, debit: 0, credit: amount }],
      totals: { currencyId: "INR", amountUntaxed: amount, amountTax: 0, amountTotal: amount },
    });
    await JournalEntry.create([je("IN-LAST", lastDay2330, bank, inc, 1000), je("EX-LAST", lastDay2330, exp, bank, 100), je("IN-THIS", firstDay0030, bank, inc, 5000)]);
    const ask = (tenant: string, text: string) => tryErpAssistant({ tenantId: tenant, userId: adminUserId, role: "admin", module: "admin", conversationId: randomUUID(), text, requestId: randomUUID() });
    const res = await ask(t, "P&L last month");
    expect(res?.structured).toMatchObject({ type: "profit_loss", revenue: 1000, expenses: 100, netProfit: 900 });

    // Invoice fallback (no posted ledger): an invoice late on the period's last IST day is included.
    const t2 = `ist-inv-${randomUUID()}`;
    await Organization.create({ name: "IST Inv", subdomain: t2, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active" });
    invalidateEntitlementsCache(t2);
    const cust = await Customer.create({ tenantId: t2, createdBy: adminUserId, header: { name: "C", displayName: "C" } });
    const issued: any = await SalesInvoice.findOne({ tenantId, status: { $nin: ["draft", "cancelled"] } }).lean();
    const { _id, number, ...rest } = issued;
    await SalesInvoice.create([
      { ...rest, tenantId: t2, customerId: cust._id, number: "INV-IST-1", invoiceDate: lastDay2330, totalAmount: 700 },
      { ...rest, tenantId: t2, customerId: cust._id, number: "INV-IST-2", invoiceDate: firstDay0030, totalAmount: 9000 },
    ]);
    const inv = await ask(t2, "P&L last month");
    expect(inv?.structured).toMatchObject({ status: "incomplete_data", revenue: 700, invoiceCount: 1 });
  });
});

describe("Customer save failures keep the draft recoverable without duplicates", () => {
  it("a failed write is reported as NOT saved, unlocks the draft, and a retry saves exactly once", async () => {
    const conv = randomUUID();
    await askAdmin("create a customer named Retry Traders, company", conv);
    const create = vi.spyOn(Customer, "create").mockRejectedValueOnce(new Error("write failed"));
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("NOT saved") });
    create.mockRestore();
    expect(await Customer.countDocuments({ tenantId, "header.name": "Retry Traders" })).toBe(0);
    const saved = await askAdmin("confirm customer", conv);
    expect(saved?.structured?.type).toBe("customer_saved");
    const [count, audits] = await Promise.all([
      Customer.countDocuments({ tenantId, "header.name": "Retry Traders" }),
      CrmAuditLog.countDocuments({ tenantId, record_type: "Customer", new_value: "Retry Traders (Company)" }),
    ]);
    expect([count, audits]).toEqual([1, 1]);
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "MISSING_FIELD" }); // no second save
    expect(await Customer.countDocuments({ tenantId, "header.name": "Retry Traders" })).toBe(1);
  });

  it("an unknown outcome keeps the lock so a retry can never create a second record", async () => {
    const conv = randomUUID();
    await askAdmin("create a customer named Unknown Outcome Ltd, company", conv);
    const create = vi.spyOn(Customer, "create").mockRejectedValueOnce(new Error("timeout"));
    const exists = vi.spyOn(Customer, "exists").mockRejectedValueOnce(new Error("db unreachable") as any);
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "ACTION_UNCERTAIN" });
    create.mockRestore(); exists.mockRestore();
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "BUSINESS_RULE" });
    expect(await Customer.countDocuments({ tenantId, "header.name": "Unknown Outcome Ltd" })).toBe(0);
  });
});

describe("Truthful outcomes and stale sensitive actions", () => {
  it("a customer saved before its audit write failed is reported as saved, and a retry creates nothing", async () => {
    const conv = randomUUID();
    await askAdmin("create a customer named Partial Save Co, company", conv);
    const audit = vi.spyOn(CrmAuditLog, "create").mockRejectedValueOnce(new Error("audit store down"));
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "ACTION_PARTIAL", message: expect.stringContaining("WAS saved") });
    audit.mockRestore();
    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: "BUSINESS_RULE" });
    expect(await Customer.countDocuments({ tenantId, "header.name": "Partial Save Co" })).toBe(1);
  });

  it("an expired role-change proposal is never executed from chat", async () => {
    const leo = await User.create({ tenantId, name: "Leo Paul", email: "leo@aupulens.test", phone: "9876500004", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" });
    const conv = randomUUID();
    const proposal = await askAdmin("promote Leo Paul to sales manager", conv);
    const proposalId = (proposal?.structured as any).proposalId;
    await AiCommandProposal.updateOne({ _id: proposalId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: "BUSINESS_RULE", message: expect.stringContaining("expired") });
    expect((await User.findById(leo._id).lean())?.userRole).toBe("sales-executive");
    expect(((await AiCommandProposal.findById(proposalId).lean()) as any)?.status).toBe("expired");
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: leo._id })).toBe(0);
  });
});
