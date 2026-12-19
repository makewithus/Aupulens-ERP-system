import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import BankStatement from "@/models/finance/BankStatement";
import Budget from "@/models/finance/Budget";
import Customer from "@/models/sales/Customer";
import Dimension from "@/models/finance/Dimension";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Attendance from "@/models/hr/Attendance";
import Department from "@/models/hr/Department";
import Employee from "@/models/hr/Employee";
import SalaryStructure from "@/models/hr/SalaryStructure";
import Warehouse from "@/models/inventory/Warehouse";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount, setRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { matchBankLine } from "@/lib/accounting/bankReconcile";
import { createAllocationSchedule, executeDriverAllocation } from "@/lib/accounting/allocations";
import { approvePaymentRun, createPaymentRun, settlePaymentRunFeedback } from "@/lib/accounting/paymentRuns";
import { assessTaxCase, createTaxCase, postTaxDemandPayment, resolveTaxCaseOutcome } from "@/lib/accounting/taxCases";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { TransactionLockError } from "@/lib/accounting/transactionLock";
import type { JournalOrigin } from "@/lib/accounting/postingGuard";
import { closeFiscalYear, YearEndError } from "@/lib/accounting/yearEndClose";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { approveRunNote, finalizeStatementRun, generateStatementRun } from "@/lib/accounting/statements/statementRuns";
import { notesTemplate } from "@/lib/accounting/statements/notes";
import { buildAuditorStatutoryPack, renderAuditorPackXlsx } from "@/lib/accounting/statements/auditorPack";
import { checkLedgerInvariants, checkExtendedInvariants } from "@/lib/accounting/invariants";
import { verifyAuditChain } from "@/lib/audit/chain";
import { orchestrateCloseRun, advanceCloseRunState, decideCloseRunLock } from "@/lib/agents/proactive/closeOrchestrator";
import { BUDGET_PERIOD, BUDGET_SEGMENT, BUDGET_STATUS, DOCUMENT_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, transition } from "@/lib/kernel";
import { approveMatchedVendorBill } from "@/lib/purchase/threeWayMatch";
import { invoiceDeliveredSaleOrder } from "@/lib/sales/salesEngine";
import { seedStatutorySchemesForTenant } from "@/lib/hr/statutorySchemes";
import { tokenizeEmployeeBank } from "@/lib/hr/employeePrivacy";

/**
 * §67.15 (PRD §67 pp. 52-53) + GT-FIN-E07 / GT-FIN-E09:
 * 14-month continuous ledger verification simulation spanning FY 2025-26 (Apr 2025 - Mar 2026)
 * through year-end close and into Months 13-14 (Apr - May 2026, FY 2026-27), driven through
 * real Sales, Procurement, Inventory, HR Payroll, Bank Reconciliation, Tax, Payment Run, and
 * Allocation engines, plus §62.1.11 Auditor-Ready Statutory Pack export & verification.
 */

export interface FourteenMonthSimReport {
  tenantId: string;
  monthsSimulated: number;
  fy2526ProfitMinor: number;
  expectedFy2526ProfitMinor: number;
  realSalesInvoicesPosted: number;
  realPurchaseBillsApproved: number;
  realStockTransfersValidated: number;
  realPayrollRunsFinalised: number;
  realBankLinesMatched: number;
  gstOutputMinor: number;
  gstInputMinor: number;
  tdsPayableMinor: number;
  closingBsAssetsMinor: number;
  openingNextFyAssetsMinor: number;
  closingBsEqualsNextOpening: boolean;
  nextFyOpeningPlNetMinor: number;
  backdatedPostRefused: boolean;
  backdatedRefusalCode: string;
  finE01RunSettled: boolean;
  gtTax01Verified: boolean;
  gtFinE07PlantShareMinor: number;
  gtFinE07OfficeShareMinor: number;
  gtFinE09NovBudgetVarianceMinor: number;
  managementVsStatutoryTie: boolean;
  finalizedRunId: string;
  finalizedRunStatus: string;
  auditorPackSheetsCount: number;
  invariantsOk: boolean;
  extendedInvariantsOk: boolean;
  inv8Ok: boolean;
  auditChainOk: boolean;
}

type SimAcctKey =
  | "bank"
  | "ar"
  | "ap"
  | "deposit"
  | "taxRefund"
  | "inventory"
  | "cogs"
  | "ppe"
  | "accumDepr"
  | "borrowing"
  | "shareCapital"
  | "retainedEarnings"
  | "ociReserve"
  | "revenue"
  | "power"
  | "rent"
  | "salary"
  | "deprExp";

const SIM_ACCOUNTS: Record<SimAcctKey, { accountClass: string; name?: RegExp }> = {
  bank: { accountClass: "bank" },
  ar: { accountClass: "trade_receivable" },
  ap: { accountClass: "trade_payable" },
  deposit: { accountClass: "deposit" },
  taxRefund: { accountClass: "tax_input", name: /Advance income tax|TDS receivable/i },
  inventory: { accountClass: "inventory" },
  cogs: { accountClass: "material_cost" },
  ppe: { accountClass: "ppe", name: /^Computers$/i },
  accumDepr: { accountClass: "accumulated_depreciation", name: /computers/i },
  borrowing: { accountClass: "borrowing", name: /Term loans/i },
  shareCapital: { accountClass: "share_capital" },
  retainedEarnings: { accountClass: "retained_earnings" },
  ociReserve: { accountClass: "reserves" },
  revenue: { accountClass: "revenue", name: /Sale of/i },
  power: { accountClass: "other_expense", name: /Power and fuel/i },
  rent: { accountClass: "other_expense", name: /^Rent$/i },
  salary: { accountClass: "employee_cost", name: /Salaries and wages/i },
  deprExp: { accountClass: "depreciation_expense" },
};

function weekdaysInMonth(year: number, month: number): Date[] {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const out: Date[] = [];
  for (let d = 1; d <= days; d++) {
    const dt = new Date(Date.UTC(year, month - 1, d));
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(dt);
  }
  return out;
}

export async function runFourteenMonthSimulation(tenantId: string): Promise<FourteenMonthSimReport> {
  const adminOid = new mongoose.Types.ObjectId();
  const cfoOid = new mongoose.Types.ObjectId();
  const empUserId = new mongoose.Types.ObjectId();
  const adminId = String(adminOid);
  const cfoId = String(cfoOid);
  const adminActor = { kind: "user" as const, id: adminId, role: "admin", name: "Sim Maker" };
  const cfoActor = { kind: "user" as const, id: cfoId, role: "admin", name: "Sim CFO" };

  await Organization.create({
    name: "Sim 14M Manufacturing Pvt Ltd",
    subdomain: tenantId,
    ownerUserId: adminOid,
    tier: "enterprise",
    isActive: true,
    subscriptionStatus: "active",
    settings: {
      country: "IN",
      state: "Karnataka",
      gstin: "29AAACA0001A1Z5",
      timezone: "Asia/Kolkata",
      ledger: { v2: { reports: true } },
      kernel: {
        inventory: { enabled: true },
        procurement: { enabled: true },
        sales: { enabled: true },
        hr: { enabled: true },
      },
    },
  });

  await applyStartingChart({
    tenantId,
    createdBy: adminId,
    rows: inStartingChart(["manufacturing", "ind-as"]),
  });
  await ensureDefaultPostingRules();
  await seedStatutorySchemesForTenant(tenantId, { actorId: adminId });

  const ids = {} as Record<SimAcctKey, string>;
  for (const [key, spec] of Object.entries(SIM_ACCOUNTS) as Array<[SimAcctKey, { accountClass: string; name?: RegExp }]>) {
    const query: Record<string, unknown> = { tenantId, accountClass: spec.accountClass };
    if (spec.name) query.name = spec.name;
    const doc = await Account.findOne(query).select("_id").lean<{ _id?: unknown } | null>();
    if (!doc?._id) throw new Error(`Missing chart account for ${key} (${spec.accountClass})`);
    ids[key] = String(doc._id);
  }
  await setRoleAccount(tenantId, "retained_earnings", ids.retainedEarnings, { userId: adminId });
  await setRoleAccount(tenantId, "oci_reserve", ids.ociReserve, { userId: adminId });
  await setRoleAccount(tenantId, "ap_control", ids.ap, { userId: adminId });
  await setRoleAccount(tenantId, "inventory", ids.inventory, { userId: adminId });
  await setRoleAccount(tenantId, "cogs", ids.cogs, { userId: adminId });
  await setRoleAccount(tenantId, "default_revenue", ids.revenue, { userId: adminId });
  await setRoleAccount(tenantId, "ar_control", ids.ar, { userId: adminId });
  await setRoleAccount(tenantId, "bank", ids.bank, { userId: adminId });
  await setRoleAccount(tenantId, "salary_expense", ids.salary, { userId: adminId });

  const [plantDim, officeDim] = await Dimension.create([
    { tenantId, kind: "department", code: "PLANT", name: "Manufacturing Plant", active: true },
    { tenantId, kind: "department", code: "OFFICE", name: "Corporate Office", active: true },
  ]);

  const wh = await Warehouse.create({
    tenantId,
    warehouseCode: "WH-SIM",
    name: "Sim Main Warehouse",
    status: "active",
    createdBy: adminOid,
  });
  await ensureDefaultLocations(tenantId, String(wh._id), adminId);

  const item = await ItemMaster.create({
    tenantId,
    code: "SIM-FRAME",
    name: "Precision Frame Unit",
    nameNorm: "precision frame unit",
    kind: "stock",
    uom: { base: "PCS" },
    valuation: "moving_average",
    standardCostMinor: 400_00, // ₹400 unit cost
    hsnSac: String(9003),
    gstRate: 18,
    accounts: {
      inventory: new mongoose.Types.ObjectId(ids.inventory),
      cogs: new mongoose.Types.ObjectId(ids.cogs),
      revenue: new mongoose.Types.ObjectId(ids.revenue),
      price_variance: new mongoose.Types.ObjectId(ids.cogs),
    },
    source: { module: "inventory" },
  });

  // Real Vendor Party + Customer Party/Legacy mirror
  const vendorParty = await Party.create({
    tenantId,
    kind: "company",
    legalName: "Bharat Optical Blanks Ltd",
    displayName: "Bharat Optical Blanks Ltd",
    nameNorm: "bharat optical blanks ltd",
    gstins: [{ gstin: "29AAACV0001B1Z2", stateCode: "29", status: "active" }],
    source: { module: "purchase" },
  });
  await PartyRole.create({ tenantId, partyId: vendorParty._id, role: "vendor", status: "active" });

  const customerParty = await Party.create({
    tenantId,
    kind: "company",
    legalName: "Metro Retail Optics",
    displayName: "Metro Retail Optics",
    nameNorm: "metro retail optics",
    gstins: [{ gstin: "29AAACC0002B1Z2", stateCode: "29", status: "active" }],
    source: { module: "sales" },
  });
  await PartyRole.create({
    tenantId,
    partyId: customerParty._id,
    role: "customer",
    status: "active",
    terms: { currency: "INR", creditLimitMinor: 500_000_000 },
  });
  const customerDoc = await Customer.create({
    tenantId,
    header: { name: "Metro Retail Optics", displayName: "Metro Retail Optics" },
    gstin: "29AAACC0002B1Z2",
    shipping_address: { state_name: "Karnataka" },
    createdBy: adminId,
  });
  await Party.updateOne({ _id: customerParty._id }, { $set: { "legacyRefs.customerIds": [String(customerDoc._id)] } });

  const vendorDoc = await Customer.create({
    tenantId,
    header: { name: "State Power Utility MSME" },
    contact_details: { email: "power@utility.in", phone: "9888877770" },
    createdBy: adminId,
  });
  const vendorOid = vendorDoc._id as mongoose.Types.ObjectId;

  // HR master setup for real kernel payroll runs
  const hrDept = await Department.create({ tenantId, name: "Operations", code: "OPS" });
  const salaryStruct = await SalaryStructure.create({
    tenantId,
    name: "Sim Standard KA",
    version: 1,
    components: [
      { code: "BASIC", kind: "earning", formula: String(3_000_000), inWages: true, taxable: true, prorate: true, accountRole: "salary_expense" },
      { code: "HRA", kind: "earning", formula: String(1_200_000), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
      { code: "SPECIAL", kind: "earning", formula: String(800_000), inWages: false, taxable: true, prorate: true, accountRole: "salary_expense" },
    ],
  });
  const emp = await Employee.create({
    tenantId,
    employeeCode: "SIM-EMP-01",
    userId: empUserId,
    firstName: "Asha",
    lastName: "Rao",
    email: "asha@sim14m.test",
    phone: "9900112233",
    departmentId: hrDept._id,
    workStateCode: "KA",
    taxRegime: "new",
    structureId: salaryStruct._id,
    dateOfJoining: new Date("2025-01-01"),
    lifecycleStatus: "active",
    bank: tokenizeEmployeeBank(tenantId, "123400009999", "HDFC0000123"),
  });

  const post = async (
    dateStr: string,
    lines: Array<{ acct: SimAcctKey; debit?: number; credit?: number; label: string; partnerId?: mongoose.Types.ObjectId; dimensions?: Record<string, string> }>,
    ref: string,
    origin: JournalOrigin = "manual",
  ) =>
    createPostedJournalEntry({
      tenantId,
      origin,
      voucherType: "journal",
      header: { journalType: "general", date: new Date(`${dateStr}T06:30:00.000Z`), ref },
      lineIds: lines.map((l) => ({
        accountId: new mongoose.Types.ObjectId(ids[l.acct]),
        debit: l.debit ?? 0,
        credit: l.credit ?? 0,
        label: l.label,
        ...(l.partnerId ? { partnerId: l.partnerId } : {}),
        ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      })),
      createdBy: adminId,
    });

  // Track real engine counters + running Bank GL balance for INV-10 statement match
  let realSalesInvoicesPosted = 0;
  let realPurchaseBillsApproved = 0;
  let realStockTransfersValidated = 0;
  let realPayrollRunsFinalised = 0;
  let realBankLinesMatched = 0;
  let fySalesMinor = 0;
  let fyCogsMinor = 0;
  let fyPayrollMinor = 0;

  // Month 1 (Apr 2025): Opening Capital ₹50L + Machinery ₹12L + Term Loan ₹10L
  await post("2025-04-01", [
    { acct: "bank", debit: 5_000_000, label: "Share capital inflow" },
    { acct: "shareCapital", credit: 5_000_000, label: "Issued share capital" },
  ], "M01 Opening Capital", "opening_balance");
  await post("2025-04-10", [
    { acct: "ppe", debit: 1_200_000, label: "CNC Machinery" },
    { acct: "bank", credit: 1_200_000, label: "Machinery payment" },
  ], "M01 Capex");
  await post("2025-04-15", [
    { acct: "bank", debit: 1_000_000, label: "Term loan drawdown" },
    { acct: "borrowing", credit: 1_000_000, label: "HDFC Term Loan" },
  ], "M01 Borrowing");

  // Real Procurement + Inventory + GST + TDS 194C (Apr 2025): PO for 1,500 pcs @ ₹400 = ₹6,00,000 + 18% GST = ₹7,08,000 (TDS ₹6,000)
  const { doc: po } = await createDocument({
    tenantId,
    docType: "purchase.order",
    actor: adminActor,
    idempotencyKey: "sim-po-1",
    data: {
      partnerId: String(vendorParty._id),
      placeOfSupply: "Karnataka",
      orderLines: [{ productId: item._id, itemId: item._id, name: "Precision Frame Unit", productQty: 1500, priceUnit: 400, taxRate: 18 }],
    },
  });
  await transition({ tenantId, docType: "purchase.order", docId: String(po._id), action: "submit", actor: adminActor, idempotencyKey: "sim-po-sub" });
  await transition({ tenantId, docType: "purchase.order", docId: String(po._id), action: "approve", actor: cfoActor, idempotencyKey: "sim-po-app" });

  const { doc: rcpt } = await createDocument({
    tenantId,
    docType: "inventory.transfer",
    actor: adminActor,
    idempotencyKey: "sim-rcpt-1",
    data: {
      operation: "receipt",
      partyId: vendorParty._id,
      warehouseId: String(wh._id),
      scheduledAt: new Date("2025-04-18T10:00:00.000Z"),
      source: { type: "purchase.order", id: po._id, number: String(po.name ?? "PO-SIM-1") },
      lines: [{ itemId: item._id, qtyDemand: 1500, qtyDone: 1500, unitCostMinor: 400_00 }],
    },
  });
  await transition({
    tenantId,
    docType: "inventory.transfer",
    docId: String(rcpt._id),
    action: "validate",
    actor: adminActor,
    idempotencyKey: "sim-rcpt-val",
    payload: { doneAt: "2025-04-18T10:00:00.000Z" },
  });
  realStockTransfersValidated += 1;

  const bill = await Invoice.create({
    tenantId,
    name: "BILL-SIM-001",
    moveType: "in_invoice",
    partnerId: vendorParty._id,
    vendorId: vendorParty._id,
    purchaseOrderId: po._id,
    supplierState: "Karnataka",
    placeOfSupply: "Karnataka",
    invoiceDate: new Date("2025-04-20T00:00:00.000Z"),
    dueDate: new Date("2025-05-20T00:00:00.000Z"),
    invoiceLines: [{ productId: item._id, name: "Precision Frame Unit", quantity: 1500, priceUnit: 400, priceSubtotal: 600_000, taxIds: [], taxRate: 18, itcEligible: true }],
    amountUntaxed: 600_000,
    amountTax: 108_000,
    amountTotal: 708_000,
    gstInputEligible: true,
    state: DOCUMENT_STATUS.DRAFT,
    createdBy: adminOid,
  });
  await approveMatchedVendorBill({
    tenantId,
    billId: String(bill._id),
    actor: cfoActor,
    date: "2025-04-20T10:00:00.000Z",
    tds: { section: "194C", rate: 1, amount: 6000 },
    idempotencyKey: "sim-bill-app-1",
  });
  realPurchaseBillsApproved += 1;

  // GT-FIN-E09: Seed November budget for Power & Utilities = ₹6,50,000
  await Budget.create({
    tenantId,
    name: "FY2025-26 Operating Budget",
    fiscalYear: "Apr 2025 - Mar 2026",
    period: BUDGET_PERIOD.MONTHLY,
    status: BUDGET_STATUS.ACTIVE,
    createdBy: adminOid,
    lines: [
      {
        accountId: new mongoose.Types.ObjectId(ids.power),
        segment: BUDGET_SEGMENT.EXPENSE,
        amounts: [{ periodLabel: "Nov 2025", amount: 650_000 }],
      },
    ],
  });

  // Helper running one full month through real Sales Order -> Delivery (COGS) -> GST Invoice -> Bank Match + real HR Payroll run
  const runRealMonth = async (y: number, m: number, trackFy: boolean) => {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const saleQty = 100;
    const unitPrice = 1000; // ₹1,00,000 taxable + ₹18,000 GST = ₹1,18,000

    // 1. Sales Order -> Confirm -> Validate Delivery (COGS ₹40,000) -> GST Invoice (₹1,00,000 + 18% GST)
    const { doc: so } = await createDocument({
      tenantId,
      docType: "sales.order",
      actor: adminActor,
      idempotencyKey: `sim-so-${ym}`,
      data: {
        partyId: customerParty._id,
        placeOfSupply: "Karnataka",
        invoicePolicy: "delivered",
        lines: [{ itemId: item._id, name: "Precision Frame Unit", qty: saleQty, unitPrice, taxRate: 18 }],
      },
    });
    const conf = await transition({
      tenantId,
      docType: "sales.order",
      docId: String(so._id),
      action: "confirm",
      actor: adminActor,
      idempotencyKey: `sim-so-conf-${ym}`,
      payload: { warehouseId: String(wh._id) },
    });
    if (!conf.doc.deliveryTransferIds?.length) {
      throw new Error(`Sales order ${ym} did not produce a delivery transfer (status=${conf.doc.status ?? conf.doc.salesOrderStatus}, reason=${conf.doc.credit?.reason ?? "unknown"}).`);
    }
    const delId = String(conf.doc.deliveryTransferIds[0]);
    await transition({
      tenantId,
      docType: "inventory.transfer",
      docId: delId,
      action: "validate",
      actor: adminActor,
      idempotencyKey: `sim-del-val-${ym}`,
      payload: { doneAt: `${ym}-10T10:00:00.000Z` },
    });
    realStockTransfersValidated += 1;

    const invOut = await invoiceDeliveredSaleOrder({
      tenantId,
      orderId: String(so._id),
      actor: adminActor,
      invoiceDate: `${ym}-12T06:30:00.000Z`,
      idempotencyKey: `sim-inv-${ym}`,
    });
    realSalesInvoicesPosted += 1;
    if (trackFy) {
      fySalesMinor += 100_000_00;
      fyCogsMinor += 40_000_00;
    }

    // 2. Customer Receipt (₹1,18,000), settle SalesInvoice AR, and match via real BankStatement + `matchBankLine`
    const collJe = await post(`${ym}-15`, [
      { acct: "bank", debit: 118_000, label: `Collection ${ym}` },
      { acct: "ar", credit: 118_000, label: `AR Receipt ${ym}`, partnerId: customerParty._id as mongoose.Types.ObjectId },
    ], `COL-${ym}`);
    await SalesInvoice.updateOne(
      { _id: invOut.invoice._id, tenantId },
      {
        $set: {
          status: SALES_INVOICE_STATUS.PAID,
          payments: [{ amount: 118_000, date: new Date(`${ym}-15T06:30:00.000Z`), method: "bank", reference: `COL-${ym}` }],
        },
      },
    );
    const bankLine = collJe.lineIds.find((l: any) => String(l.accountId) === ids.bank);
    if (bankLine?._id) {
      const stmt = await BankStatement.create({
        tenantId,
        header: {
          name: `BNK-${ym}`,
          journalId: new mongoose.Types.ObjectId(ids.bank),
          date: new Date(`${ym}-15T06:30:00.000Z`),
          balance_start: 0,
          balance_end_real: 0,
        },
        lineIds: [{ date: new Date(`${ym}-15T06:30:00.000Z`), payment_ref: `COL-${ym}`, amount: 118_000, isReconciled: false }],
        status: DOCUMENT_STATUS.DRAFT,
      });
      await matchBankLine({
        tenantId,
        statementId: String(stmt._id),
        lineId: String((stmt.lineIds[0] as any)._id),
        journalEntryId: String(collJe._id),
        journalLineId: String(bankLine._id),
        userId: adminId,
      });
      realBankLinesMatched += 1;
    }

    // 3. Real HR Payroll Run (`hr.payroll_run`: lock_inputs -> compute -> approve(SoD) -> finalise)
    const wdays = weekdaysInMonth(y, m);
    await Attendance.insertMany(wdays.map((d) => ({ tenantId, employeeId: emp._id, date: d, status: "present" })));
    const periodStart = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
    const periodEnd = new Date(Date.UTC(y, m - 1, lastDay, 12, 0, 0));
    const { doc: pr } = await createDocument({
      tenantId,
      docType: "hr.payroll_run",
      actor: adminActor,
      idempotencyKey: `sim-pr-create-${ym}`,
      data: {
        payrollCode: `PAY-${ym}`,
        kernelMode: true,
        departmentId: hrDept._id,
        payrollPeriod: { month: m, year: y, startDate: periodStart, endDate: periodEnd },
      },
    });
    await transition({ tenantId, docType: "hr.payroll_run", docId: String(pr._id), action: "lock_inputs", actor: adminActor, idempotencyKey: `sim-pr-lock-${ym}` });
    await transition({
      tenantId,
      docType: "hr.payroll_run",
      docId: String(pr._id),
      action: "compute",
      payload: { employeeInputs: { [String(emp._id)]: { tdsOverrideMinor: 1500_00 } } },
      actor: adminActor,
      idempotencyKey: `sim-pr-comp-${ym}`,
    });
    await transition({ tenantId, docType: "hr.payroll_run", docId: String(pr._id), action: "approve", actor: cfoActor, idempotencyKey: `sim-pr-app-${ym}` });
    const finPr = await transition({ tenantId, docType: "hr.payroll_run", docId: String(pr._id), action: "finalise", actor: cfoActor, idempotencyKey: `sim-pr-fin-${ym}` });
    realPayrollRunsFinalised += 1;
    if (trackFy && finPr.doc.salaryExpenseJournalId) {
      const prJe = await JournalEntry.findById(finPr.doc.salaryExpenseJournalId).lean<any>();
      const drMinor = Math.round(
        (prJe?.lineIds ?? []).reduce((s: number, l: any) => s + Number(l.debit || 0), 0) * 100,
      );
      fyPayrollMinor += drMinor;
    }
  };

  // Months 1..12 (Apr 2025 - Mar 2026) operating cadence
  const fyMonths: Array<[number, number]> = [
    [2025, 4], [2025, 5], [2025, 6], [2025, 7], [2025, 8], [2025, 9],
    [2025, 10], [2025, 11], [2025, 12], [2026, 1], [2026, 2], [2026, 3],
  ];

  let gtFinE07PlantShareMinor = 0;
  let gtFinE07OfficeShareMinor = 0;
  let finE01RunSettled = false;

  for (const [y, m] of fyMonths) {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    await runRealMonth(y, m, true);

    // GT-FIN-E07 (Oct 2025): ₹3,00,000 rent via real AllocationSchedule + executeDriverAllocation
    if (ym === "2025-10") {
      const sched = await createAllocationSchedule(tenantId, {
        name: "Facility Rent Allocation",
        targetAccountId: ids.rent,
        offsetAccountId: ids.bank,
        driverType: "area",
        frequency: "monthly",
        targets: [
          { label: "Plant", weight: 60, dimensions: { departmentId: String(plantDim._id) } },
          { label: "Office", weight: 40, dimensions: { departmentId: String(officeDim._id) } },
        ],
        createdBy: adminId,
      });
      await executeDriverAllocation(tenantId, String(sched._id), {
        poolMinor: 30_000_000,
        date: new Date("2025-10-25T06:30:00.000Z"),
        userId: adminId,
      });
      const deptPl = await buildStatement({
        tenantId,
        type: "pl",
        from: "2025-10-01",
        to: "2025-10-31",
        columns: "total",
        breakdown: ["department"],
        view: "statutory",
      });
      const rentRow = deptPl.rows.find((r) => r.accountId === ids.rent);
      const plantIdx = deptPl.columns.findIndex((c) => c.dims?.departmentId === String(plantDim._id));
      const officeIdx = deptPl.columns.findIndex((c) => c.dims?.departmentId === String(officeDim._id));
      gtFinE07PlantShareMinor = plantIdx >= 0 ? (rentRow?.cells?.[plantIdx]?.amountMinor ?? 0) : 0;
      gtFinE07OfficeShareMinor = officeIdx >= 0 ? (rentRow?.cells?.[officeIdx]?.amountMinor ?? 0) : 0;
    }

    // GT-FIN-E09 + FIN-E01 (Nov 2025): Power actual ₹7,00,000 booked to AP, paid via SoD payment run
    if (ym === "2025-11") {
      await post(`${ym}-26`, [
        { acct: "power", debit: 700_000, label: "Nov Power Utility Bill", partnerId: vendorOid },
        { acct: "ap", credit: 700_000, label: "Nov Power AP", partnerId: vendorOid },
      ], "GT-FIN-E09 Power Actual");
      const pwrBill = await Invoice.create({
        tenantId,
        name: "PWR-2025-11",
        moveType: "in_invoice",
        partnerId: vendorOid,
        payableAccountId: new mongoose.Types.ObjectId(ids.ap),
        invoiceDate: new Date("2025-11-26T00:00:00.000Z"),
        dueDate: new Date("2025-11-30T00:00:00.000Z"),
        amountTotal: 700_000,
        amountResidual: 700_000,
        state: DOCUMENT_STATUS.POSTED,
        paymentState: "not_paid",
        createdBy: adminId,
      });
      const payRun = await createPaymentRun(tenantId, {
        billIds: [String(pwrBill._id)],
        bankAccountId: ids.bank,
        createdBy: adminId,
        bankDetailsByParty: [
          { partyId: String(vendorOid), isMsme: true, accountNumber: "445566778899", ifsc: "HDFC0001234" },
        ],
      });
      await approvePaymentRun(tenantId, String(payRun._id), cfoId, { confirmBankOverrides: true });
      const settled = await settlePaymentRunFeedback(
        tenantId,
        String(payRun._id),
        [{ billId: String(pwrBill._id), status: "confirmed" }],
        cfoId,
        new Date("2025-11-29T06:30:00.000Z"),
      );
      finE01RunSettled = settled.status === "settled";
    }

    // Quarter-end depreciation (Jun, Sep, Dec, Mar) ₹30,000/qtr
    if ([6, 9, 12, 3].includes(m)) {
      await post(`${ym}-28`, [
        { acct: "deprExp", debit: 30_000, label: `Depreciation Q ${ym}` },
        { acct: "accumDepr", credit: 30_000, label: `Accum Depr ${ym}` },
      ], `Depreciation ${ym}`);
    }
  }

  // GT-TAX-01 (Dec 2025): contingent notice + pre-deposit (BS only) + appeal win
  const simTaxCase = await createTaxCase(tenantId, {
    caseNumber: "SIM-GST-SCN-01",
    authority: "GST",
    periodLabel: "FY 2025-26",
    noticeType: "scn",
    taxMinor: 100_000_00,
    interestMinor: 0,
    penaltyMinor: 0,
    userId: adminId,
  });
  await assessTaxCase(tenantId, String(simTaxCase._id), { probableTaxMinor: 0 });
  await postTaxDemandPayment(tenantId, {
    taxCaseId: String(simTaxCase._id),
    targetAccountId: ids.deposit,
    bankAccountId: ids.bank,
    amountMinor: 6_000_00,
    kind: "pre_deposit",
    date: new Date("2025-12-10T06:30:00.000Z"),
    userId: adminId,
  });
  const wonCase = await resolveTaxCaseOutcome(tenantId, String(simTaxCase._id), "won", {
    targetAccountId: ids.taxRefund,
    depositAccountId: ids.deposit,
    date: new Date("2026-01-20T06:30:00.000Z"),
    userId: adminId,
  });
  const gtTax01Verified = wonCase.taxCase.stage === "won" && wonCase.taxCase.refundReceivableMinor === 6_000_00;

  // Read GST/TDS balances generated by real Sales, Purchase & Payroll engines
  const tbFy = await buildStatement({ tenantId, type: "tb", from: "2025-04-01", to: "2026-03-31", view: "statutory" });
  const sumClassBalance = async (cls: string) => {
    const accIds = new Set((await Account.find({ tenantId, accountClass: cls }).select("_id").lean<any[]>()).map((a) => String(a._id)));
    return tbFy.rows
      .filter((r) => r.accountId && accIds.has(r.accountId))
      .reduce((s, r) => s + Math.abs(r.cells?.[0]?.amountMinor ?? 0), 0);
  };
  const gstOutCgst = await getRoleAccount(tenantId, "gst_output_cgst").catch(() => null);
  const gstOutSgst = await getRoleAccount(tenantId, "gst_output_sgst").catch(() => null);
  const gstInCgst = await getRoleAccount(tenantId, "gst_input_cgst").catch(() => null);
  const gstInSgst = await getRoleAccount(tenantId, "gst_input_sgst").catch(() => null);
  const tdsPayAcc = await getRoleAccount(tenantId, "tds_payable").catch(() => null);
  const rowAbs = (id?: string) => (id ? Math.abs(tbFy.rows.find((r) => r.accountId === id)?.cells?.[0]?.amountMinor ?? 0) : 0);
  const gstOutputMinor = rowAbs(gstOutCgst ? String(gstOutCgst._id) : undefined) + rowAbs(gstOutSgst ? String(gstOutSgst._id) : undefined);
  const gstInputMinor = rowAbs(gstInCgst ? String(gstInCgst._id) : undefined) + rowAbs(gstInSgst ? String(gstInSgst._id) : undefined);
  const tdsPayableMinor = tdsPayAcc ? rowAbs(String(tdsPayAcc._id)) : await sumClassBalance("tax_output");

  // GT-FIN-E09 verification
  const novBudgetPl = await buildStatement({
    tenantId,
    type: "pl",
    from: "2025-11-01",
    to: "2025-11-30",
    columns: "total",
    view: "management",
    compare: "budget",
  });
  const powerRow = novBudgetPl.rows.find((r) => r.accountId === ids.power);
  const actualPowerMinor = powerRow?.cells?.[0]?.amountMinor ?? 0;
  const budgetPowerMinor = powerRow?.cells?.[1]?.amountMinor ?? 0;
  const gtFinE09NovBudgetVarianceMinor = Math.abs(powerRow?.cells?.[2]?.amountMinor ?? (actualPowerMinor - budgetPowerMinor));

  // Management vs Statutory P&L tie check for FY 2025-26 prior to year-end close
  const [statPl, mgmtPl] = await Promise.all([
    buildStatement({ tenantId, type: "pl", from: "2025-04-01", to: "2026-03-31", view: "statutory" }),
    buildStatement({ tenantId, type: "pl", from: "2025-04-01", to: "2026-03-31", view: "management" }),
  ]);
  const statProfit = statPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;
  const mgmtProfit = mgmtPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;
  const managementVsStatutoryTie = statProfit === mgmtProfit;
  // Sales ₹12L - COGS ₹4.80L - real Payroll - Rent ₹3L - Power ₹7L - Depr ₹1.20L
  const expectedFy2526ProfitMinor = fySalesMinor - fyCogsMinor - fyPayrollMinor - 30_000_000 - 70_000_000 - 12_000_000;

  // Generate & Finalize Schedule III Statutory StatementRun BEFORE closeFiscalYear
  const tpl = notesTemplate("IN");
  const disclosures: Record<string, string> = {};
  for (const n of tpl.notes) disclosures[n.id] = `Verified ${n.title} disclosure for FY 2025-26.`;
  const questionnaire: Record<string, string> = {};
  for (const q of tpl.questionnaire) questionnaire[q.id] = "Not applicable / none identified.";
  const ratioExplanations: Record<string, string> = {};
  const div2Ratios = (tpl.ratios as unknown as Record<string, Array<{ id: string }>>)?.["IN-S3-DIV2"] ?? [];
  for (const r of div2Ratios) ratioExplanations[r.id] = "First full year of operations in simulation.";

  const runDraft = await generateStatementRun({
    tenantId,
    layoutId: "IN-S3-DIV2",
    from: "2025-04-01",
    to: "2026-03-31",
    unit: "rupees",
    userId: adminId,
    facts: {
      currentPortions: { [ids.borrowing]: 25_000_000 },
      disclosures,
      questionnaire,
      ratioExplanations,
      weightedAverageShares: 500_000,
    },
  });
  for (const note of runDraft.notes.filter((n) => n.applicable)) {
    await approveRunNote({ tenantId, runId: String(runDraft._id), noteId: note.noteId, userId: adminId });
  }
  const finalRun = await finalizeStatementRun({ tenantId, runId: String(runDraft._id), userId: adminId });

  // March 2026 year-end close orchestration + two-person lock + closeFiscalYear
  const preCloseExt = await checkExtendedInvariants(tenantId);
  if (!preCloseExt.inv4.ok || !preCloseExt.inv6.ok || !preCloseExt.inv7.ok || !preCloseExt.inv8.ok || !preCloseExt.inv10.ok) {
    throw new Error(`Pre-close extended invariants failed: ${JSON.stringify(preCloseExt)}`);
  }
  await orchestrateCloseRun(tenantId, 2026, 3, { asOf: new Date("2026-04-05T10:00:00Z"), defaultOwnerId: adminId });
  const lockRequest = await advanceCloseRunState({
    tenantId,
    fiscalYear: 2026,
    month: 3,
    targetState: "locked",
    reason: "14-month sim close after INV-1..10 verified (GST/AP settlement falls in April)",
    actor: adminActor,
  });
  await decideCloseRunLock({
    tenantId,
    requestId: String(lockRequest.lockApprovalRequestId),
    actor: cfoActor,
    decision: "approve",
  });
  let fy2526ProfitMinor = statProfit;
  try {
    const closeOut = await closeFiscalYear(tenantId, "2025-26", { userId: adminId, userRole: "admin" });
    fy2526ProfitMinor = closeOut.profitMinor;
  } catch (err) {
    if (!(err instanceof YearEndError && err.code === "ALREADY_CLOSED")) throw err;
  }

  // AT-29 check: back-dated posting into closed FY 2025-26 refused
  let backdatedPostRefused = false;
  let backdatedRefusalCode = "";
  try {
    await post("2026-02-15", [
      { acct: "power", debit: 1000, label: "Backdated attempt" },
      { acct: "bank", credit: 1000, label: "Backdated cash" },
    ], "Illegal backdated post");
  } catch (err) {
    if (err instanceof FiscalYearClosedError || err instanceof YearEndError || err instanceof TransactionLockError) {
      backdatedPostRefused = true;
      backdatedRefusalCode = String((err as { code?: string }).code ?? err.name);
    } else {
      throw err;
    }
  }

  // Continuity check on Month 13 boundary
  const [closingBs, openingNextBs, preAprPl] = await Promise.all([
    buildStatement({ tenantId, type: "bs", from: "2025-04-01", to: "2026-03-31", view: "statutory" }),
    buildStatement({ tenantId, type: "bs", from: "2026-04-01", to: "2026-04-01", view: "statutory" }),
    buildStatement({ tenantId, type: "pl", from: "2026-04-01", to: "2026-04-01", view: "statutory" }),
  ]);
  const closingBsAssetsMinor = closingBs.rows.find((r) => r.id === "bs.total_assets")?.cells?.[0]?.amountMinor ?? 0;
  const openingNextFyAssetsMinor = openingNextBs.rows.find((r) => r.id === "bs.total_assets")?.cells?.[0]?.amountMinor ?? 0;
  const closingBsEqualsNextOpening = closingBsAssetsMinor > 0 && closingBsAssetsMinor === openingNextFyAssetsMinor;
  const nextFyOpeningPlNetMinor = preAprPl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells?.[0]?.amountMinor ?? 0;

  // Months 13 & 14 (Apr & May 2026, FY 2026-27) through full real Sales/Inventory/Bank/Payroll flows
  await runRealMonth(2026, 4, false);
  await runRealMonth(2026, 5, false);

  // §62.1.11 Auditor-Ready Statutory Pack export (XLSX + JSON) & system invariants
  const pack = await buildAuditorStatutoryPack(tenantId, String(finalRun._id));
  const packXlsx = await renderAuditorPackXlsx(pack);
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(packXlsx as any);

  const [inv, ext, chain] = await Promise.all([
    checkLedgerInvariants(tenantId),
    checkExtendedInvariants(tenantId),
    verifyAuditChain(tenantId),
  ]);

  return {
    tenantId,
    monthsSimulated: 14,
    fy2526ProfitMinor,
    expectedFy2526ProfitMinor,
    realSalesInvoicesPosted,
    realPurchaseBillsApproved,
    realStockTransfersValidated,
    realPayrollRunsFinalised,
    realBankLinesMatched,
    gstOutputMinor,
    gstInputMinor,
    tdsPayableMinor,
    closingBsAssetsMinor,
    openingNextFyAssetsMinor,
    closingBsEqualsNextOpening,
    nextFyOpeningPlNetMinor,
    backdatedPostRefused,
    backdatedRefusalCode,
    finE01RunSettled,
    gtTax01Verified,
    gtFinE07PlantShareMinor,
    gtFinE07OfficeShareMinor,
    gtFinE09NovBudgetVarianceMinor,
    managementVsStatutoryTie,
    finalizedRunId: String(finalRun._id),
    finalizedRunStatus: finalRun.status,
    auditorPackSheetsCount: wb.worksheets.length,
    invariantsOk: inv.ok,
    extendedInvariantsOk: ext.inv4.ok && ext.inv6.ok && ext.inv7.ok && ext.inv8.ok && ext.inv10.ok,
    inv8Ok: ext.inv8.ok,
    auditChainOk: chain.ok,
  };
}
