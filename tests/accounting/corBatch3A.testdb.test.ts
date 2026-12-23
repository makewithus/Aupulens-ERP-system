/**
 * §61.14 Batch 3A (COR-20 core):
 * 1. New companies created via register, auth/org/create, and platform createOrganization start on core kernel engines
 *    (logistics stays optional/off).
 * 2. Fresh-signup trading company runs kernel receipt/delivery (INV-GL holds) and kernel hr.payroll_run under strict
 *    enforce, with separate PF / ESI / PT / TDS payable journal lines.
 * 3. Billing a PO received via kernel InventoryTransfer through the bill route clears GRNI (no double count).
 * 4. AP-agent autonomous and checkpoint-approved bills for a received PO clear GRNI instead of debiting expense.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
vi.mock("@/lib/platform/auth/adminRbac", () => ({ requireCapability: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/entitlements/assignPlan", () => ({ assignPlan: vi.fn(async () => undefined) }));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import SalaryStructure from "@/models/hr/SalaryStructure";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createDocument, transition } from "@/lib/kernel";
import { processIncomingBill } from "@/lib/agents/apClerk";
import { recordCodingDecision } from "@/lib/agents/codingMemory";
import { updatePolicy } from "@/lib/agents/autonomy";
import { createOrganization } from "@/lib/platform/organizations/create";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as orgCreateRoute } from "@/app/api/auth/org/create/route";
import { POST as createTransferRoute } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransferRoute } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as createBillRoute } from "@/app/api/finance/bills/route";
import { PATCH as patchBillRoute } from "@/app/api/finance/bills/[id]/route";
import { POST as decideRoute } from "@/app/api/v2/proposals/[id]/decide/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const oid = () => new mongoose.Types.ObjectId();

const as = (tenantId: string, id: string, role = "admin", name = "User") => {
  activeUser = { id, tenantId, role, name, email: `${role}@${tenantId}.test` };
};

const jsonReq = (body: unknown, method = "POST", url = "http://localhost:3000/api/test") =>
  new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function buildNovWeekdays2026(): Array<{ date: Date; status: "present" }> {
  const out: Array<{ date: Date; status: "present" }> = [];
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.UTC(2026, 10, d, 6, 30));
    if (dt.getUTCDay() !== 0 && dt.getUTCDay() !== 6) out.push({ date: dt, status: "present" });
  }
  return out;
}

describe.skipIf(!run)("§61.14 Batch 3A (COR-20 core)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      Invoice.init(),
      PurchaseOrder.init(),
      Product.init(),
      StockLedgerMove.init(),
      AiWorkflowPolicy.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("enables core kernel engines on all three new-company creation paths while keeping logistics optional", async () => {
    const sub1 = `b3a-reg-${RUN}`;
    const r1 = await registerRoute(
      jsonReq({
        name: "Owner",
        email: "o1@b3a.test",
        phone: "9999999991",
        password: "password123",
        companyName: "Reg Co",
        subdomain: sub1,
        coaAdditions: ["trading"],
      }),
    );
    expect(r1.status).toBe(201);
    const owner1 = await User.findOne({ tenantId: sub1 }).lean<any>();
    const org1 = await Organization.findOne({ subdomain: sub1 }).lean<any>();

    const sub2 = `b3a-org-${RUN}`;
    as(sub1, String(owner1._id), "admin", "Owner");
    const r2 = await orgCreateRoute(jsonReq({ name: "Second Co", subdomain: sub2, coaAdditions: ["trading"] }));
    expect(r2.status).toBe(201);
    const org2 = await Organization.findOne({ subdomain: sub2 }).lean<any>();

    const sub3 = `b3a-plat-${RUN}`;
    await createOrganization(
      { adminId: String(owner1._id), email: "plat@b3a.test", name: "Plat Admin", roles: ["super_admin"], ip: "127.0.0.1", userAgent: "test" } as any,
      {
        name: "Plat Co",
        subdomain: sub3,
        organizationType: "sme",
        ownerName: "Owner3",
        ownerEmail: "o3@b3a.test",
        ownerPhone: "9999999993",
        ownerPassword: "password123",
        coaAdditions: ["trading"],
      },
    );
    const org3 = await Organization.findOne({ subdomain: sub3 }).lean<any>();

    for (const org of [org1, org2, org3]) {
      expect(org?.settings?.ledger?.v2?.reports).toBe(true);
      expect(org?.settings?.kernel?.inventory?.enabled).toBe(true);
      expect(org?.settings?.kernel?.procurement?.enabled).toBe(true);
      expect(org?.settings?.kernel?.sales?.enabled).toBe(true);
      expect(org?.settings?.kernel?.hr?.enabled).toBe(true);
      expect(org?.settings?.kernel?.manufacturing?.enabled).toBe(true);
      expect(org?.settings?.kernel?.crm?.enabled).toBe(true);
      expect(org?.settings?.kernel?.logistics?.enabled).not.toBe(true);
      expect(org?.settings?.modules?.logistics?.enabled).not.toBe(true);
    }
  }, 60_000);

  it("runs fresh-signup trading company through kernel receipt/delivery (INV-GL) and kernel payroll with split statutory lines", async () => {
    const T = `b3a-live-${RUN}`;
    const reg = await registerRoute(
      jsonReq({
        name: "Founder",
        email: "founder@b3a.test",
        phone: "9876543210",
        password: "password123",
        companyName: "Fresh Trading",
        subdomain: T,
        coaAdditions: ["trading"],
      }),
    );
    expect(reg.status).toBe(201);
    const founder = await User.findOne({ tenantId: T }).lean<any>();
    const approver = await User.create({
      tenantId: T,
      name: "Approver",
      email: "approver@b3a.test",
      phone: "9876543211",
      password: "Password@123",
      role: "finance",
      status: "active",
    });

    // Strict guard mode verifies real starting chart works without hidden H-* rejections
    await Organization.updateOne({ subdomain: T }, { $set: { "settings.ledger.guardMode": "enforce" } });
    as(T, String(founder._id), "admin", "Founder");

    const wh = await Warehouse.create({ tenantId: T, name: "Main WH", warehouseCode: "WH1", createdBy: founder._id });
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Widget A" },
      tab_general_information: { type: "consu", standard_price: 500, list_price: 800, default_code: "WID-A" },
      createdBy: founder._id,
    } as any);
    const vendor = await Vendor.create({ tenantId: T, name: "Supply Co", category: "raw" });
    const cust = await Customer.create({ tenantId: T, header: { name: "Buyer Co", is_company: true }, createdBy: founder._id } as any);

    // Receipt via legacy screen route delegates cleanly to kernel InventoryTransfer
    const rCreate = await createTransferRoute(
      jsonReq({
        header: { operationType: "incoming", partnerId: String(vendor._id), warehouseId: String(wh._id), sourceDocument: "PO-LIVE-1" },
        operations_tab: [{ productId: String(prod._id), demand: 10, done: 10, unitCostMinor: 50000 }],
      }),
    );
    expect(rCreate.status).toBe(201);
    const rId = (await rCreate.json()).transfer._id;
    const rDone = await patchTransferRoute(jsonReq({ status: "posted" }, "PATCH"), { params: Promise.resolve({ id: rId }) });
    expect(rDone.status).toBe(200);

    // Delivery via legacy screen route
    const dCreate = await createTransferRoute(
      jsonReq({
        header: { operationType: "outgoing", partnerId: String(cust._id), warehouseId: String(wh._id), sourceDocument: "SO-LIVE-1" },
        operations_tab: [{ productId: String(prod._id), demand: 4, done: 4 }],
      }),
    );
    expect(dCreate.status).toBe(201);
    const dId = (await dCreate.json()).transfer._id;
    const dDone = await patchTransferRoute(jsonReq({ status: "posted" }, "PATCH"), { params: Promise.resolve({ id: dId }) });
    expect(dDone.status).toBe(200);

    expect(await StockLedgerMove.countDocuments({ tenantId: T })).toBe(2);
    const inv = await checkLedgerInvariants(T);
    expect(inv.ok).toBe(true);

    // Kernel payroll run: emp 1 at ₹20k (ESI + PF), emp 2 at ₹30k (PF + PT) + TDS override so all 4 heads post
    const dept = await Department.create({ tenantId: T, name: "Ops", code: "OPS" });
    const structEsi = await SalaryStructure.create({
      tenantId: T,
      name: "ESI KA",
      version: 1,
      components: [
        { code: "BASIC", kind: "earning", formula: "1200000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "HRA", kind: "earning", formula: "500000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "SPECIAL", kind: "earning", formula: "300000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    });
    const structPt = await SalaryStructure.create({
      tenantId: T,
      name: "PT KA",
      version: 1,
      components: [
        { code: "BASIC", kind: "earning", formula: "2000000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "HRA", kind: "earning", formula: "1000000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      ],
    });
    const emp = await Employee.create({
      tenantId: T,
      employeeCode: "E-01",
      firstName: "Meera",
      lastName: "K",
      email: "meera@b3a.test",
      phone: "9876543299",
      departmentId: dept._id,
      workStateCode: "KA",
      taxRegime: "new",
      structureId: structEsi._id,
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
    });
    const emp2 = await Employee.create({
      tenantId: T,
      employeeCode: "E-02",
      firstName: "Ravi",
      lastName: "M",
      email: "ravi@b3a.test",
      phone: "9876543298",
      departmentId: dept._id,
      workStateCode: "KA",
      taxRegime: "new",
      structureId: structPt._id,
      dateOfJoining: new Date("2026-01-01"),
      lifecycleStatus: "active",
    });
    const days = buildNovWeekdays2026();
    await Attendance.insertMany([
      ...days.map((a) => ({ tenantId: T, employeeId: emp._id, date: a.date, status: "present" })),
      ...days.map((a) => ({ tenantId: T, employeeId: emp2._id, date: a.date, status: "present" })),
    ]);

    const { doc: runDoc } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: {
        payrollCode: "PAY-B3A-11",
        departmentId: dept._id,
        payrollPeriod: {
          month: 11,
          year: 2026,
          startDate: new Date("2026-11-01T00:00:00+05:30"),
          endDate: new Date("2026-11-30T23:59:59+05:30"),
        },
      },
      actor: { kind: "user", id: String(founder._id), role: "admin" },
    });
    expect(runDoc.kernelMode).toBe(true);

    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_inputs", actor: { kind: "user", id: String(founder._id), role: "admin" }, idempotencyKey: `lock-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "compute", payload: { employeeInputs: { [String(emp._id)]: { tdsOverrideMinor: 50000 } } }, actor: { kind: "user", id: String(founder._id), role: "admin" }, idempotencyKey: `comp-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "approve", actor: { kind: "user", id: String(approver._id), role: "finance" }, idempotencyKey: `appr-${RUN}` });
    const fin = await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "finalise", actor: { kind: "user", id: String(approver._id), role: "finance" }, idempotencyKey: `fin-${RUN}` });

    const je: any = await JournalEntry.findById(fin.doc.salaryExpenseJournalId).lean();
    const labels = je.lineIds.map((l: any) => String(l.label || ""));
    expect(labels.some((l: string) => l.startsWith("PF_PAYABLE "))).toBe(true);
    expect(labels.some((l: string) => l.startsWith("ESI_PAYABLE "))).toBe(true);
    expect(labels.some((l: string) => l.startsWith("PT_PAYABLE "))).toBe(true);
    expect(labels.some((l: string) => l.startsWith("TDS_392_PAYABLE "))).toBe(true);
    expect(labels.some((l: string) => l.startsWith("PF_ESI_PAYABLE "))).toBe(false);

    const bank = await getRoleAccount(T, "bank");
    const paid = await transition({
      tenantId: T,
      docType: "hr.payroll_run",
      docId: String(runDoc._id),
      action: "mark_paid",
      payload: { bankAccountId: String(bank._id), disbursementRef: "UTR-B3A" },
      actor: { kind: "user", id: String(approver._id), role: "finance" },
      idempotencyKey: `pay-${RUN}`,
    });
    expect(paid.doc.status).toBe("paid");
    expect((await checkLedgerInvariants(T)).ok).toBe(true);
  }, 60_000);

  it("clears GRNI on bills for kernel InventoryTransfer receipts AND on AP-agent autonomous + checkpoint bills", async () => {
    const T = `b3a-grni-${RUN}`;
    const maker = String(oid());
    const checker = String(oid());
    await Organization.create({
      name: "GRNI Test",
      subdomain: T,
      ownerUserId: maker,
      settings: { ledger: { v2: { reports: true } }, kernel: { inventory: { enabled: true } } },
    });
    await User.create([
      { _id: maker, tenantId: T, name: "Maker", email: "m@grni.test", phone: "9000000001", password: "Password@123", role: "admin", status: "active" },
      { _id: checker, tenantId: T, name: "Checker", email: "c@grni.test", phone: "9000000002", password: "Password@123", role: "finance", status: "active" },
    ]);
    await applyStartingChart({ tenantId: T, createdBy: maker, rows: inStartingChart(["trading"]) });
    const grni = await getRoleAccount(T, "grni");
    const expense = await getRoleAccount(T, "default_expense");
    const wh = await Warehouse.create({ tenantId: T, name: "WH", warehouseCode: "WHG", createdBy: maker });
    const vendor = await Vendor.create({ tenantId: T, name: "Steel Vendor", category: "materials" });
    const partyPartner = await Customer.create({ tenantId: T, header: { name: "Steel Vendor", is_company: true }, createdBy: maker } as any);
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Steel Rod" },
      tab_general_information: { type: "consu", standard_price: 100, list_price: 150, default_code: "SR-1" },
      createdBy: maker,
    } as any);

    // Helper: create PO and receive qty via kernel InventoryTransfer
    const makePoAndKernelReceipt = async (poName: string, qty: number, unitRupees: number) => {
      const po = await PurchaseOrder.create({
        tenantId: T,
        name: poName,
        partnerId: vendor._id,
        status: "approved",
        orderLines: [{ productId: prod._id, name: "Steel Rod", productQty: qty, priceUnit: unitRupees, priceSubtotal: qty * unitRupees }],
        totals: { amountUntaxed: qty * unitRupees, amountTax: 0, amountTotal: qty * unitRupees },
        createdBy: maker,
      } as any);
      const { doc: tr } = await createDocument({
        tenantId: T,
        docType: "inventory.transfer",
        data: {
          operation: "receipt",
          partyId: String(vendor._id),
          warehouseId: String(wh._id),
          source: { type: "purchase.order", id: po._id, number: poName },
          lines: [{ itemId: String(prod._id), qtyDemand: qty, qtyDone: qty, unitCostMinor: unitRupees * 100 }],
        },
        actor: { kind: "user", id: maker, role: "admin" },
      });
      await transition({ tenantId: T, docType: "inventory.transfer", docId: String(tr._id), action: "validate", actor: { kind: "user", id: maker, role: "admin" }, idempotencyKey: `val-${poName}-${RUN}` });
      return po;
    };

    // (a) Legacy bill screen billing a PO received via kernel InventoryTransfer clears GRNI
    await makePoAndKernelReceipt("PO-KERN-BILL", 10, 100);
    as(T, maker, "admin");
    const billRes = await createBillRoute(
      jsonReq({
        partnerId: String(partyPartner._id),
        poReference: "PO-KERN-BILL",
        poMatchStatus: "matched",
        invoiceLines: [{ productId: String(prod._id), name: "Steel Rod", quantity: 10, priceUnit: 100, priceSubtotal: 1000, accountId: expense._id }],
        amountUntaxed: 1000,
        amountTax: 0,
        amountTotal: 1000,
        dueDate: new Date(),
      }),
    );
    expect(billRes.status).toBe(200);
    const billId = (await billRes.json()).item._id;
    expect((await patchBillRoute(jsonReq({ state: "pending_approval" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    as(T, checker, "finance");
    expect((await patchBillRoute(jsonReq({ state: "approved" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);
    expect((await patchBillRoute(jsonReq({ state: "posted" }, "PATCH"), { params: Promise.resolve({ id: billId }) })).status).toBe(200);

    const postedBill: any = await Invoice.findById(billId).lean();
    expect(postedBill.invoiceLines[0].grniClearedMinor).toBe(100000);
    const billJe: any = await JournalEntry.findById(postedBill.journalId).lean();
    expect(billJe.lineIds.find((l: any) => String(l.accountId) === String(grni._id))?.debit).toBe(1000);
    expect(billJe.lineIds.some((l: any) => String(l.accountId) === String(expense._id) && l.debit > 0)).toBe(false);

    // (b) AP-agent autonomous bill for a received PO clears GRNI
    await makePoAndKernelReceipt("PO-AP-AUTO", 5, 200);
    await updatePolicy(T, "ap-clerk", { killSwitchEnabled: true, maxAutonomyLevel: "execute" }, { kind: "user", id: maker, role: "admin" });
    await recordCodingDecision({
      tenantId: T,
      partnerKey: `vendor:${String(vendor._id)}`,
      partnerLabel: "Steel Vendor",
      description: "Steel Rod",
      accountId: String(expense._id),
      accountCode: expense.code,
      accountName: expense.name,
      rememberPattern: true,
    });
    const autoOut = await processIncomingBill(T, {
      billNumber: "AP-AUTO-1",
      vendorName: "Steel Vendor",
      vendorId: String(vendor._id),
      poReference: "PO-AP-AUTO",
      lines: [{ description: "Steel Rod", quantity: 5, amountUntaxedMinor: 100000 }],
    });
    expect(autoOut.mode).toBe("autonomous");
    const autoBill: any = await Invoice.findById(autoOut.invoiceId).lean();
    expect(autoBill.invoiceLines[0].grniClearedMinor).toBe(100000);
    const autoJe: any = await JournalEntry.findOne({ tenantId: T, "header.ref": "AP-AUTO-1" }).lean();
    expect(autoJe.lineIds.find((l: any) => String(l.accountId) === String(grni._id))?.debit).toBe(1000);
    expect(autoJe.lineIds.some((l: any) => String(l.accountId) === String(expense._id) && l.debit > 0)).toBe(false);

    // (c) AP-agent checkpoint bill approved via /api/v2/proposals/[id]/decide clears GRNI at approval time
    await makePoAndKernelReceipt("PO-AP-CHK", 4, 250);
    // A vendor with no learned coding; the order must be theirs (F47: another vendor's order is a mismatch).
    const newVendor = await Vendor.create({ tenantId: T, name: "New Steel Supplier", category: "raw" } as any);
    await PurchaseOrder.updateOne({ tenantId: T, name: "PO-AP-CHK" }, { $set: { partnerId: newVendor._id } });
    const chkOut = await processIncomingBill(T, {
      billNumber: "AP-CHK-1",
      vendorName: "New Steel Supplier",
      poReference: "PO-AP-CHK",
      lines: [{ description: "Steel Rod", quantity: 4, amountUntaxedMinor: 100000 }],
    });
    expect(chkOut.mode).toBe("checkpoint");
    as(T, maker, "admin");
    const decRes = await decideRoute(
      jsonReq({ decision: "approve" }, "POST", `http://localhost:3000/api/v2/proposals/${chkOut.proposalId}/decide`),
      { params: Promise.resolve({ id: chkOut.proposalId! }) },
    );
    expect(decRes.status).toBe(200);
    const chkBill: any = await Invoice.findOne({ tenantId: T, name: "AP-CHK-1" }).lean();
    expect(chkBill.invoiceLines[0].grniClearedMinor).toBe(100000);
    const chkJe: any = await JournalEntry.findOne({ tenantId: T, "header.ref": "AP-CHK-1" }).lean();
    expect(chkJe.lineIds.find((l: any) => String(l.accountId) === String(grni._id))?.debit).toBe(1000);
    expect(chkJe.lineIds.some((l: any) => String(l.accountId) === String(expense._id) && l.debit > 0)).toBe(false);
  }, 60_000);
});
