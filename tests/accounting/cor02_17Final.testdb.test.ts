/**
 * §61.14 COR-02 & COR-17:
 * - COR-02: New companies post PF/ESI/PT/LWF payables to 211420/211430/211440/211450 and employer PF/ESI to 710210;
 *   existing companies with only 211410 + 710110 continue working via legacy fallback.
 * - COR-17: POST /api/sales/invoices creates a credit note linked to an original invoice, flips journal sign,
 *   blocks payments on a credit note (400), blocks referencing another credit note (400), and reduces AR ageing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import Product from "@/models/inventory/Product";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import SalaryStructure from "@/models/hr/SalaryStructure";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { buildAgedPartnerReport } from "@/lib/accounting/reports";
import { createDocument, transition } from "@/lib/kernel";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as createSalesInvoiceRoute } from "@/app/api/sales/invoices/route";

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

describe.skipIf(!run)("§61.14 COR-02 & COR-17", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([
      Organization.init(),
      User.init(),
      Account.init(),
      AccountRole.init(),
      JournalEntry.init(),
      Product.init(),
      SalesInvoice.init(),
    ]);
    await ensureDefaultPostingRules();
  }, 120_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("COR-02: posts PF/ESI/PT payables to separate GL accounts and employer PF/ESI to 710210; legacy 211410 fallback still works", async () => {
    const T = `cor02-new-${RUN}`;
    const reg = await registerRoute(
      jsonReq({
        name: "Owner",
        email: "o@cor02.test",
        phone: "9876543210",
        password: "password123",
        companyName: "COR02 Co",
        subdomain: T,
        state: "Karnataka",
      }),
    );
    expect(reg.status).toBe(201);
    const owner = await User.findOne({ tenantId: T }).lean<any>();
    const approver = await User.create({
      tenantId: T,
      name: "Approver",
      email: "a@cor02.test",
      phone: "9876543211",
      password: "Password@123",
      role: "finance",
      status: "active",
    });
    await Organization.updateOne({ subdomain: T }, { $set: { "settings.ledger.guardMode": "enforce" } });

    const dept = await Department.create({ tenantId: T, name: "Ops", code: "OPS" });
    const structEsi = await SalaryStructure.create({
      tenantId: T,
      name: "ESI KA",
      version: 1,
      components: [
        { code: "BASIC", kind: "earning", formula: "1200000", inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
        { code: "HRA", kind: "earning", formula: "800000", inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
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
    const emp1 = await Employee.create({ tenantId: T, employeeCode: "E1", firstName: "M", lastName: "K", email: "m@cor02.test", phone: "9000000001", departmentId: dept._id, workStateCode: "KA", taxRegime: "new", structureId: structEsi._id, dateOfJoining: new Date("2026-01-01"), lifecycleStatus: "active" });
    const emp2 = await Employee.create({ tenantId: T, employeeCode: "E2", firstName: "R", lastName: "S", email: "r@cor02.test", phone: "9000000002", departmentId: dept._id, workStateCode: "KA", taxRegime: "new", structureId: structPt._id, dateOfJoining: new Date("2026-01-01"), lifecycleStatus: "active" });
    const days = buildNovWeekdays2026();
    await Attendance.insertMany([
      ...days.map((a) => ({ tenantId: T, employeeId: emp1._id, date: a.date, status: "present" })),
      ...days.map((a) => ({ tenantId: T, employeeId: emp2._id, date: a.date, status: "present" })),
    ]);

    const { doc: runDoc } = await createDocument({
      tenantId: T,
      docType: "hr.payroll_run",
      data: { payrollCode: `PR-COR02-${RUN}`, departmentId: dept._id, payrollPeriod: { month: 11, year: 2026 } },
      actor: { kind: "user", id: String(owner._id), role: "admin" },
    });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "lock_inputs", actor: { kind: "user", id: String(owner._id), role: "admin" }, idempotencyKey: `c2-l-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "compute", payload: { employeeInputs: { [String(emp1._id)]: { tdsOverrideMinor: 50000 } } }, actor: { kind: "user", id: String(owner._id), role: "admin" }, idempotencyKey: `c2-c-${RUN}` });
    await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "approve", actor: { kind: "user", id: String(approver._id), role: "finance" }, idempotencyKey: `c2-a-${RUN}` });
    const fin = await transition({ tenantId: T, docType: "hr.payroll_run", docId: String(runDoc._id), action: "finalise", actor: { kind: "user", id: String(approver._id), role: "finance" }, idempotencyKey: `c2-f-${RUN}` });

    const je: any = await JournalEntry.findById(fin.doc.salaryExpenseJournalId).populate("lineIds.accountId", "code").lean();
    const byLabel = new Map<string, string>(je.lineIds.map((l: any) => [String(l.label).split(" ")[0], String(l.accountId?.code)]));
    expect(byLabel.get("PF_PAYABLE")).toBe("211420");
    expect(byLabel.get("ESI_PAYABLE")).toBe("211430");
    expect(byLabel.get("PT_PAYABLE")).toBe("211440");
    expect(byLabel.get("TDS_392_PAYABLE")).toBe("211110");
    expect(byLabel.get("EMPLOYER_STATUTORY")).toBe("710210");
    expect(byLabel.get("SALARY_EXPENSE")).toBe("710110");
    expect((await checkLedgerInvariants(T)).ok).toBe(true);

    // Back-compat: existing tenant with ONLY 211410 resolves pf/esi/pt/lwf cleanly without ROLE_NOT_SET
    const Tleg = `cor02-leg-${RUN}`;
    await Account.create({ tenantId: Tleg, code: "211410", accountCode: "211410", name: "PF, ESI and professional tax payable", accountName: "PF, ESI and professional tax payable", accountClass: "tax_output" });
    await Account.create({ tenantId: Tleg, code: "710110", accountCode: "710110", name: "Salaries and wages", accountName: "Salaries and wages", accountClass: "employee_cost" });
    expect((await getRoleAccount(Tleg, "pf_payable")).code).toBe("211410");
    expect((await getRoleAccount(Tleg, "esi_payable")).code).toBe("211410");
    expect((await getRoleAccount(Tleg, "pt_payable")).code).toBe("211410");
    expect((await getRoleAccount(Tleg, "lwf_payable")).code).toBe("211410");
    expect((await getRoleAccount(Tleg, "employer_statutory_expense")).code).toBe("710110");
  }, 60_000);

  it("COR-17: linked credit note reverses AR/revenue/GST, rejects payments and chained credit notes", async () => {
    const T = `cor17-${RUN}`;
    const reg = await registerRoute(
      jsonReq({
        name: "Owner",
        email: "o@cor17.test",
        phone: "9876543210",
        password: "password123",
        companyName: "COR17 Co",
        subdomain: T,
        state: "Karnataka",
      }),
    );
    expect(reg.status).toBe(201);
    const owner = await User.findOne({ tenantId: T }).lean<any>();
    as(T, String(owner._id), "admin", "Owner");
    const buyer = await Customer.create({ tenantId: T, header: { name: "Buyer CN", is_company: true }, createdBy: owner._id } as any);
    const prod = await Product.create({
      tenantId: T,
      header: { name: "Widget" },
      tab_general_information: { type: "consu", standard_price: 500, list_price: 1000, default_code: "W-CN" },
      createdBy: owner._id,
    } as any);

    const invRes = await createSalesInvoiceRoute(
      jsonReq({
        customerId: String(buyer._id),
        status: "saved",
        invoiceDate: "2026-12-10",
        dueDate: "2026-12-31",
        placeOfSupply: "Maharashtra",
        lineItems: [{ productId: String(prod._id), name: "Widget", qty: 1, unitPrice: 1000, taxRate: 18 }],
      }),
    );
    expect(invRes.status).toBe(201);
    const orig = (await invRes.json()).data;

    // Payments rejected on credit notes
    const badPay = await createSalesInvoiceRoute(
      jsonReq({
        customerId: String(buyer._id),
        status: "saved",
        isCreditNote: true,
        originalInvoiceId: String(orig._id),
        markedFullyPaid: true,
        placeOfSupply: "Maharashtra",
        lineItems: [{ productId: String(prod._id), name: "Widget", qty: 1, unitPrice: 500, taxRate: 18 }],
      }),
    );
    expect(badPay.status).toBe(400);

    // Partial credit note (₹500 + ₹90 IGST = ₹590) linked to orig
    const cnRes = await createSalesInvoiceRoute(
      jsonReq({
        customerId: String(buyer._id),
        prefix: "CN-",
        status: "saved",
        isCreditNote: true,
        originalInvoiceId: String(orig._id),
        creditNoteReason: "Half returned",
        invoiceDate: "2026-12-11",
        dueDate: "2026-12-31",
        placeOfSupply: "Maharashtra",
        lineItems: [{ productId: String(prod._id), name: "Widget", qty: 1, unitPrice: 500, taxRate: 18 }],
      }),
    );
    expect(cnRes.status, await cnRes.clone().text()).toBe(201);
    const cn = (await cnRes.json()).data;
    expect(cn.isCreditNote).toBe(true);
    expect(String(cn.originalInvoiceId)).toBe(String(orig._id));

    // Chained credit note rejected
    const badChain = await createSalesInvoiceRoute(
      jsonReq({
        customerId: String(buyer._id),
        status: "saved",
        isCreditNote: true,
        originalInvoiceId: String(cn._id),
        placeOfSupply: "Maharashtra",
        lineItems: [{ productId: String(prod._id), name: "Widget", qty: 1, unitPrice: 100, taxRate: 18 }],
      }),
    );
    expect(badChain.status).toBe(400);

    const aged = await buildAgedPartnerReport({ tenantId: T, type: "receivable", asOfDate: new Date("2026-12-31") });
    expect(aged.totals.total).toBe(590); // 1180 - 590
    expect((await checkLedgerInvariants(T)).ok).toBe(true);
  }, 60_000);
});

