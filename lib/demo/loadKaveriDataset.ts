import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import Task from "@/models/admin/Task";
import AccountType from "@/models/finance/AccountType";
import Account, { type IAccount } from "@/models/finance/Account";
import BankAccount from "@/models/finance/BankAccount";
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Invoice from "@/models/finance/Invoice";
import Asset from "@/models/finance/Asset";
import Expense from "@/models/finance/Expense";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Employee from "@/models/hr/Employee";
import Payroll from "@/models/hr/Payroll";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Attendance from "@/models/hr/Attendance";
import CrmAccount from "@/models/crm/Account";
import CrmLead from "@/models/crm/Lead";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmActivity from "@/models/crm/Activity";
import Project from "@/models/shared/Project";
import AiWorkflowRun from "@/models/ai/AiWorkflowRun";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import {
  AI_ATTENTION_PRIORITY,
  AI_ATTENTION_STATUS,
  AI_AUTONOMY_LEVEL,
  AI_RUN_STATUS,
  DOCUMENT_STATUS,
  ENTITY_STATUS,
  ORGANIZATION_STATUS,
  ORGANIZATION_TIER,
  PAYMENT_STATE,
  PAYMENT_STATUS,
  PAYMENT_TYPE,
  PAYROLL_STATUS,
  PRODUCT_STATUS,
  PRODUCTION_STATUS,
  PROJECT_STATUS,
  Q2C_STATUS,
  QUOTE_STATUS,
  SALES_INVOICE_STATUS,
  STOCK_MOVE_STATUS,
  SUBSCRIPTION_STATUS,
  TASK_STATUS,
} from "@/lib/constants/statuses";
import {
  DEMO_TENANT_ID,
  DEMO_USER_EMAIL,
  DEMO_USER_PASSWORD,
} from "./config";

const DAY_MS = 86_400_000;

const STATE_NAMES: Record<string, string> = {
  "21": "Odisha",
  "24": "Gujarat",
  "27": "Maharashtra",
  "29": "Karnataka",
  "30": "Goa",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "07": "Delhi",
  "06": "Haryana",
  "09": "Uttar Pradesh",
  "19": "West Bengal",
  "08": "Rajasthan",
  "23": "Madhya Pradesh",
};

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseUtcDayMs(isoDate: string): number {
  const [y, m, d] = isoDate.slice(0, 10).split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/**
 * Shift YYYY-MM-DD by shiftDays using 06:00:00Z so the calendar date is
 * identical in both UTC and Asia/Kolkata (+05:30).
 */
function shiftIsoDate(isoDate: string, shiftDays: number): Date {
  const baseMs = parseUtcDayMs(isoDate);
  return new Date(baseMs + shiftDays * DAY_MS + 6 * 3_600_000);
}

function shiftIsoString(isoDate: string, shiftDays: number): string {
  return shiftIsoDate(isoDate, shiftDays).toISOString().slice(0, 10);
}

function readJson<T>(dir: string, filename: string): T {
  const full = path.join(dir, filename);
  return JSON.parse(fs.readFileSync(full, "utf-8")) as T;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function isSafeDemoDatabaseName(dbName: string): boolean {
  return /(demo|test|local|sandbox|qa)/i.test(dbName);
}

export function assertSafeDemoMongoTarget(mongoUri: string, dbName?: string): void {
  if (/uchpvpd\.mongodb\.net|yliw2l1\.mongodb\.net/i.test(mongoUri)) {
    throw new Error(
      "Refusing to run demo loader against a protected production cluster host.",
    );
  }
  const effectiveDb = dbName || mongoose.connection?.name || "";
  if (!effectiveDb || !isSafeDemoDatabaseName(effectiveDb)) {
    throw new Error(
      `Refusing to load demo dataset into non-demo database "${effectiveDb}". Database name must contain demo, test, local, sandbox, or qa.`,
    );
  }
}

export function resolveDemoDatasetDir(explicitDir?: string): string {
  const candidates = [
    explicitDir,
    process.env.DEMO_DATASET_DIR,
    path.resolve(process.cwd(), "scripts", "demo-dataset", "dataset"),
    path.resolve(process.cwd(), "..", "demo-site-specs", "kaveri-demo-dataset", "dataset"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "company.json")) && fs.existsSync(path.join(dir, "journals.json"))) {
      return dir;
    }
  }

  const generator = path.resolve(process.cwd(), "scripts", "demo-dataset", "generate_dataset.py");
  if (!fs.existsSync(generator)) {
    throw new Error(`Could not locate Kaveri dataset directory or generator script at ${generator}`);
  }

  for (const pyBin of ["python3", "python"]) {
    try {
      execFileSync(pyBin, [generator], { stdio: "pipe" });
      const generatedDir = path.resolve(process.cwd(), "scripts", "demo-dataset", "dataset");
      if (fs.existsSync(path.join(generatedDir, "company.json"))) {
        return generatedDir;
      }
    } catch {
      // Try next python executable
    }
  }

  throw new Error(
    "Failed to locate pre-generated Kaveri JSONs or execute scripts/demo-dataset/generate_dataset.py.",
  );
}

function mapAccountClassification(acc: {
  code: string;
  class: string;
  statementGroup: string;
}): {
  account_type: IAccount["account_type"];
  internal_group: IAccount["internal_group"];
  normal_balance: "debit" | "credit";
  is_contra_account?: boolean;
  reconcile: boolean;
} {
  const { code, statementGroup } = acc;
  if (code === "110100" || code === "110200" || code === "111100") {
    return {
      account_type: "asset_cash",
      internal_group: "asset",
      normal_balance: "debit",
      reconcile: code === "111100",
    };
  }
  if (code === "112100") {
    return {
      account_type: "asset_receivable",
      internal_group: "asset",
      normal_balance: "debit",
      reconcile: true,
    };
  }
  if (code.startsWith("113") || code.startsWith("114")) {
    return {
      account_type: "asset_current",
      internal_group: "asset",
      normal_balance: "debit",
      reconcile: false,
    };
  }
  if (code.startsWith("116")) {
    return {
      account_type: "asset_non_current",
      internal_group: "asset",
      normal_balance: "debit",
      reconcile: false,
    };
  }
  if (code === "129100") {
    return {
      account_type: "asset_fixed",
      internal_group: "asset",
      normal_balance: "credit",
      is_contra_account: true,
      reconcile: false,
    };
  }
  if (code.startsWith("12")) {
    return {
      account_type: "asset_fixed",
      internal_group: "asset",
      normal_balance: "debit",
      reconcile: false,
    };
  }
  if (code === "210100") {
    return {
      account_type: "liability_payable",
      internal_group: "liability",
      normal_balance: "credit",
      reconcile: true,
    };
  }
  if (code.startsWith("21")) {
    return {
      account_type: "liability_current",
      internal_group: "liability",
      normal_balance: "credit",
      reconcile: false,
    };
  }
  if (code.startsWith("22")) {
    return {
      account_type: "liability_non_current",
      internal_group: "liability",
      normal_balance: "credit",
      reconcile: false,
    };
  }
  if (code.startsWith("3")) {
    return {
      account_type: "equity",
      internal_group: "equity",
      normal_balance: "credit",
      reconcile: false,
    };
  }
  if (statementGroup === "Revenue from operations") {
    return {
      account_type: "income",
      internal_group: "income",
      normal_balance: code === "410900" ? "debit" : "credit",
      is_contra_account: code === "410900" ? true : undefined,
      reconcile: false,
    };
  }
  if (statementGroup === "Other income") {
    return {
      account_type: "income_other",
      internal_group: "income",
      normal_balance: "credit",
      reconcile: false,
    };
  }
  if (statementGroup === "Cost of materials consumed") {
    return {
      account_type: "expense_direct_cost",
      internal_group: "expense",
      normal_balance: "debit",
      reconcile: false,
    };
  }
  if (statementGroup === "Depreciation and amortisation") {
    return {
      account_type: "expense_depreciation",
      internal_group: "expense",
      normal_balance: "debit",
      reconcile: false,
    };
  }
  return {
    account_type: "expense",
    internal_group: "expense",
    normal_balance: "debit",
    reconcile: false,
  };
}

function mapJournalType(
  rawType: string,
): "sale" | "purchase" | "cash" | "bank" | "general" {
  switch (rawType) {
    case "sales_invoice":
    case "credit_note":
      return "sale";
    case "purchase_bill":
    case "expense_claim":
      return "purchase";
    case "petty_cash":
      return "cash";
    case "customer_receipt":
    case "vendor_payment":
    case "bank_charges":
    case "interest_income":
    case "loan_emi":
    case "salary_payment":
    case "statutory_payment":
    case "gst_payment":
    case "tds_deposit":
      return "bank";
    default:
      return "general";
  }
}

export interface LoadDemoDatasetOptions {
  dataDir?: string;
  tenantId?: string;
  drop?: boolean;
  verify?: boolean;
  asOfYesterday?: Date;
  log?: (msg: string) => void;
}

export interface LoadDemoDatasetResult {
  tenantId: string;
  datasetDir: string;
  shiftDays: number;
  counts: Record<string, number>;
  trialBalanceAccountsChecked: number;
  trialBalanceMismatches: Array<{ code: string; actual: number; expected: number }>;
}

export async function loadKaveriDataset(
  options: LoadDemoDatasetOptions = {},
): Promise<LoadDemoDatasetResult> {
  const tenantId = options.tenantId || DEMO_TENANT_ID;
  const shouldVerify = options.verify !== false;
  const log = options.log || (() => {});

  const uriHint = process.env.MONGODB_URI || process.env.DEMO_MONGODB_URI || "";
  assertSafeDemoMongoTarget(uriHint, mongoose.connection?.name);

  const dataDir = resolveDemoDatasetDir(options.dataDir);
  log(`Reading Kaveri dataset from ${dataDir}`);

  interface RawCompany {
    name: string;
    shortName: string;
    gstin: string;
    pan: string;
    cin: string;
    address: string;
    industry: string;
    currency: string;
    baseState: string;
    stateCode: string;
    anchorDate: string;
  }
  interface RawAccount {
    code: string;
    name: string;
    class: string;
    nature: string;
    statementGroup: string;
  }
  interface RawCustomer {
    id: string;
    name: string;
    type: string;
    segment: string;
    city: string;
    stateCode: string;
    country: string;
    gstin: string;
    paymentTermsDays: number;
    creditLimit: number;
    email: string;
    phone: string;
    customerSince: string;
  }
  interface RawVendor {
    id: string;
    name: string;
    stateCode: string;
    city: string;
    category: string;
    paymentTermsDays: number;
    gstin: string;
    email: string;
  }
  interface RawItem {
    code: string;
    name: string;
    type: string;
    uom: string;
    hsn: string;
    gstRate: number;
    standardCost?: number;
    salePrice?: number;
    reorderLevel?: number;
  }
  interface RawBom {
    id: string;
    product: string;
    outputQty: number;
    components: Array<{ item: string; qty: number }>;
  }
  interface RawWarehouse {
    code: string;
    name: string;
  }
  interface RawEmployee {
    id: string;
    name: string;
    department: string;
    designation: string;
    monthlyGross: number;
    dateOfJoining: string;
    dateOfExit?: string | null;
    pan: string;
    uan: string;
    bank: string;
    email: string;
  }
  interface RawAsset {
    id: string;
    name: string;
    account: string;
    cost: number;
    acquired: string;
    method: string;
    ratePct: number;
  }
  interface RawOpeningBalances {
    date: string;
    receivables: Record<string, number>;
    payables: Record<string, number>;
  }
  interface RawQuote {
    number: string;
    customer: string;
    date: string;
    validUntil: string;
    status: string;
    lines: Array<{ item: string; qty: number; rate: number }>;
  }
  interface RawSaleOrder {
    number: string;
    quote?: string;
    customer: string;
    date: string;
    customerPO: string;
    lines: Array<{ item: string; qty: number; rate: number }>;
    status: string;
  }
  interface RawDelivery {
    number: string;
    salesOrder: string;
    customer: string;
    date: string;
    vehicle?: string;
    lines: Array<{ item: string; qty: number }>;
  }
  interface RawInvoice {
    number: string;
    customer: string;
    salesOrder?: string | null;
    delivery?: string | null;
    date: string;
    dueDate: string;
    placeOfSupply: string;
    irn?: string | null;
    lines: Array<{
      item?: string | null;
      description?: string;
      hsn: string;
      qty: number;
      rate: number;
      gstRate: number;
      taxable: number;
    }>;
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    total: number;
  }
  interface RawCreditNote {
    number: string;
    invoice: string;
    customer: string;
    date: string;
    total: number;
  }
  interface RawReceipt {
    number: string;
    date: string;
    customer: string;
    invoice: string;
    amount: number;
    tdsDeducted?: number;
    mode: string;
  }
  interface RawPurchaseOrder {
    number: string;
    vendor: string;
    date: string;
    expectedDate: string;
    status: string;
    lines: Array<{ item: string; qty: number; rate: number }>;
  }
  interface RawBill {
    number: string;
    vendorBillNo: string;
    vendor: string;
    date: string;
    dueDate: string;
    purchaseOrder?: string | null;
    lines: Array<{
      account: string;
      description: string;
      taxable: number;
      gstRate: number;
    }>;
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    tdsDeducted: number;
    total: number;
    payable: number;
  }
  interface RawVendorPayment {
    number: string;
    date: string;
    vendor: string;
    bill: string;
    amount: number;
    mode: string;
  }
  interface RawProductionOrder {
    number: string;
    product: string;
    qty: number;
    plannedStart: string;
    completed?: string | null;
    status: string;
  }
  interface RawStockMove {
    date: string;
    item: string;
    qty: number;
    value: number;
    warehouse: string;
    ref: string;
    direction: "in" | "out";
  }
  interface RawExpenseClaim {
    number: string;
    employee: string;
    date: string;
    category: string;
    account: string;
    amount: number;
    status: string;
    receipt: boolean;
  }
  interface RawPayrollRun {
    number: string;
    month: string;
    gross: number;
    net: number;
    status: string;
    paidOn?: string | null;
  }
  interface RawPayslip {
    run: string;
    employee: string;
    paidDays: number;
    lopDays: number;
    gross: number;
    basic: number;
    hra: number;
    special: number;
    pfEmployee: number;
    esiEmployee: number;
    professionalTax: number;
    tds: number;
    net: number;
  }
  interface RawLeave {
    employee: string;
    type: string;
    from: string;
    to: string;
    days: number;
    status: string;
    reason: string;
  }
  interface RawAttendanceFile {
    rows: Array<[string, string, string, string?, string?]>;
  }
  interface RawBankStatement {
    account: string;
    openingBalance: number;
    lines: Array<{
      date: string;
      narration: string;
      ref?: string | null;
      type: string;
      credit: number;
      debit: number;
      reconciled: boolean;
    }>;
  }
  interface RawJournal {
    id: string;
    date: string;
    type: string;
    ref: string;
    memo: string;
    lines: Array<{
      account: string;
      debit: number;
      credit: number;
      party?: string;
    }>;
  }
  interface RawLead {
    id: string;
    company: string;
    contact: string;
    city: string;
    source: string;
    createdOn: string;
    status: string;
  }
  interface RawOpportunity {
    id: string;
    lead: string;
    name: string;
    value: number;
    stage: string;
    probability: number;
    expectedClose: string;
  }
  interface RawActivity {
    date: string;
    type: string;
    related: string;
    note: string;
  }
  interface RawProject {
    id: string;
    name: string;
    start: string;
    end: string;
    status: string;
  }
  interface RawTask {
    id: string;
    project: string;
    title: string;
    dueDate: string;
    status: string;
  }
  interface RawPendingAction {
    type: string;
    status: string;
    reason: string;
    vendor?: string;
    amount?: number;
    count?: number;
    createdAt?: string;
  }
  interface RawExpectedTbMonth {
    asOf: string;
    accounts: Record<string, number>;
  }

  const company = readJson<RawCompany>(dataDir, "company.json");
  const rawAccounts = readJson<RawAccount[]>(dataDir, "accounts.json");
  const rawCustomers = readJson<RawCustomer[]>(dataDir, "customers.json");
  const rawVendors = readJson<RawVendor[]>(dataDir, "vendors.json");
  const rawItems = readJson<RawItem[]>(dataDir, "items.json");
  const rawBoms = readJson<RawBom[]>(dataDir, "boms.json");
  const rawWarehouses = readJson<RawWarehouse[]>(dataDir, "warehouses.json");
  const rawEmployees = readJson<RawEmployee[]>(dataDir, "employees.json");
  const rawAssets = readJson<RawAsset[]>(dataDir, "fixed_assets.json");
  const rawOpening = readJson<RawOpeningBalances>(dataDir, "opening_balances.json");
  const rawQuotes = readJson<RawQuote[]>(dataDir, "quotes.json");
  const rawSalesOrders = readJson<RawSaleOrder[]>(dataDir, "sales_orders.json");
  const rawDeliveries = readJson<RawDelivery[]>(dataDir, "deliveries.json");
  const rawInvoices = readJson<RawInvoice[]>(dataDir, "invoices.json");
  const rawCreditNotes = readJson<RawCreditNote[]>(dataDir, "credit_notes.json");
  const rawReceipts = readJson<RawReceipt[]>(dataDir, "receipts.json");
  const rawPurchaseOrders = readJson<RawPurchaseOrder[]>(dataDir, "purchase_orders.json");
  const rawBills = readJson<RawBill[]>(dataDir, "bills.json");
  const rawVendorPayments = readJson<RawVendorPayment[]>(dataDir, "vendor_payments.json");
  const rawProductionOrders = readJson<RawProductionOrder[]>(dataDir, "production_orders.json");
  const rawStockMoves = readJson<RawStockMove[]>(dataDir, "stock_moves.json");
  const rawExpenses = readJson<RawExpenseClaim[]>(dataDir, "expense_claims.json");
  const rawPayrollRuns = readJson<RawPayrollRun[]>(dataDir, "payroll_runs.json");
  const rawPayslips = readJson<RawPayslip[]>(dataDir, "payslips.json");
  const rawLeaves = readJson<RawLeave[]>(dataDir, "leaves.json");
  const rawAttendance = readJson<RawAttendanceFile>(dataDir, "attendance.json");
  const rawBankStmt = readJson<RawBankStatement>(dataDir, "bank_statement.json");
  const rawJournals = readJson<RawJournal[]>(dataDir, "journals.json");
  const rawLeads = readJson<RawLead[]>(dataDir, "leads.json");
  const rawOpportunities = readJson<RawOpportunity[]>(dataDir, "opportunities.json");
  const rawActivities = readJson<RawActivity[]>(dataDir, "activities.json");
  const rawProjects = readJson<RawProject[]>(dataDir, "projects.json");
  const rawTasks = readJson<RawTask[]>(dataDir, "tasks.json");
  const rawPendingActions = readJson<RawPendingAction[]>(dataDir, "pending_actions.json");
  const rawExpectedTb = readJson<RawExpectedTbMonth[]>(dataDir, "expected_trial_balance.json");

  const now = new Date();
  const yesterdayUtc = options.asOfYesterday
    ? Date.UTC(
        options.asOfYesterday.getUTCFullYear(),
        options.asOfYesterday.getUTCMonth(),
        options.asOfYesterday.getUTCDate(),
      )
    : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
  const anchorUtc = parseUtcDayMs(company.anchorDate);
  const shiftDays = Math.round((yesterdayUtc - anchorUtc) / DAY_MS);

  if (options.drop) {
    log(`Clearing existing data for tenant "${tenantId}"...`);
    await Promise.all([
      Attendance.deleteMany({ tenantId }),
      LeaveRequest.deleteMany({ tenantId }),
      Payroll.deleteMany({ tenantId }),
      Employee.deleteMany({ tenantId }),
      Expense.deleteMany({ tenantId }),
      Asset.deleteMany({ tenantId }),
      BankStatement.deleteMany({ tenantId }),
      BankAccount.deleteMany({ tenantId }),
      JournalEntry.deleteMany({ tenantId }),
      Payment.deleteMany({ tenantId }),
      SalesInvoice.deleteMany({ tenantId }),
      DeliveryChallan.deleteMany({ tenantId }),
      SaleOrder.deleteMany({ tenantId }),
      SalesQuotation.deleteMany({ tenantId }),
      Invoice.deleteMany({ tenantId }),
      PurchaseOrder.deleteMany({ tenantId }),
      ManufacturingOrder.deleteMany({ tenantId }),
      BillOfMaterial.deleteMany({ tenantId }),
      StockMove.deleteMany({ tenantId }),
      Stock.deleteMany({ tenantId }),
      Product.deleteMany({ tenantId }),
      Warehouse.deleteMany({ tenantId }),
      CrmActivity.deleteMany({ tenantId }),
      CrmOpportunity.deleteMany({ tenantId }),
      CrmLead.deleteMany({ tenantId }),
      CrmAccount.deleteMany({ tenantId }),
      Task.deleteMany({ tenantId }),
      Project.deleteMany({ tenantId }),
      AiAttentionItem.deleteMany({ tenantId }),
      AiWorkflowRun.deleteMany({ tenantId }),
      Vendor.deleteMany({ tenantId }),
      Customer.deleteMany({ tenantId }),
      Account.deleteMany({ tenantId }),
      AccountType.deleteMany({ tenantId }),
      User.deleteMany({ tenantId }),
      Organization.deleteMany({ subdomain: tenantId }),
      mongoose.connection.collection("counters").deleteMany({ tenantId }),
      mongoose.connection.collection("aievents").deleteMany({ tenantId }),
      mongoose.connection.collection("salesviews").deleteMany({ tenantId }),
    ]);
  }

  // 1. Demo User & Organization
  const passwordHash = await bcrypt.hash(DEMO_USER_PASSWORD, 10);
  const existingAdmin = await User.findOne({ tenantId, email: DEMO_USER_EMAIL.toLowerCase() });
  const adminUser =
    existingAdmin ||
    (await User.create({
      tenantId,
      name: "Arjun Krishnan (Demo CFO)",
      email: DEMO_USER_EMAIL.toLowerCase(),
      phone: "+91 98400 10001",
      password: passwordHash,
      role: "admin",
      userRole: "admin",
      department: "Finance & Accounts",
      designation: "VP Finance",
      status: ENTITY_STATUS.ACTIVE,
    }));

  await Organization.findOneAndUpdate(
    { subdomain: tenantId },
    {
      name: company.name,
      subdomain: tenantId,
      ownerUserId: adminUser._id,
      isActive: true,
      status: ORGANIZATION_STATUS.ACTIVE,
      subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
      tier: ORGANIZATION_TIER.ENTERPRISE,
      maxUsers: 100,
      aiCallsPerMonth: 10000,
      settings: {
        currency: company.currency || "INR",
        timezone: "Asia/Kolkata",
        country: "India",
        state: company.baseState,
        industry: company.industry,
        isGstRegistered: true,
        gstin: company.gstin,
        addressLine1: company.address,
        city: "Coimbatore",
        pincode: "641021",
        enabledModules: [
          "admin",
          "finance",
          "sales",
          "crm",
          "inventory",
          "manufacturing",
          "hr",
          "project",
          "projects",
          "calendar",
          "document-intelligence",
          "marketplace",
          "studio",
        ],
      },
    },
    { upsert: true, new: true },
  );

  // 2. AccountTypes & Accounts (53)
  const uniqueGroups = Array.from(new Set(rawAccounts.map((a) => `${a.statementGroup}:::${a.class}`)));
  const accTypeDocs = await AccountType.insertMany(
    uniqueGroups.map((entry) => {
      const [group, cls] = entry.split(":::");
      return {
        tenantId,
        name: group,
        segment: cls,
        status: "active" as const,
        isSystem: true,
        createdBy: adminUser._id,
      };
    }),
  );
  const accTypeByGroup = new Map<string, mongoose.Types.ObjectId>();
  accTypeDocs.forEach((doc) => accTypeByGroup.set(doc.name, doc._id as mongoose.Types.ObjectId));

  const accountDocs = await Account.insertMany(
    rawAccounts.map((a) => {
      const cls = mapAccountClassification(a);
      return {
        tenantId,
        code: a.code,
        name: a.name,
        accountCode: a.code,
        accountName: a.name,
        accountType: accTypeByGroup.get(a.statementGroup),
        account_type: cls.account_type,
        internal_group: cls.internal_group,
        normal_balance: cls.normal_balance,
        is_contra_account: cls.is_contra_account,
        reconcile: cls.reconcile,
        status: "active",
        isActive: true,
        isSystemSeeded: true,
        createdBy: adminUser._id,
      };
    }),
  );
  const accountByCode = new Map<string, mongoose.Types.ObjectId>();
  accountDocs.forEach((doc) => {
    if (doc.code) accountByCode.set(doc.code, doc._id as mongoose.Types.ObjectId);
  });

  const arAccountId = accountByCode.get("112100");
  const apAccountId = accountByCode.get("210100");
  const bankGlId = accountByCode.get("111100");

  // 3. BankAccount & BankStatement
  await BankAccount.create({
    tenantId,
    accountType: "bank",
    accountName: "HDFC Bank Current A/c",
    accountCode: "111100",
    currency: "INR",
    accountNumber: "50200012345678",
    bankName: "HDFC Bank",
    ifsc: "HDFC0000123",
    isPrimary: true,
    glAccountId: bankGlId,
    createdBy: adminUser._id,
  });

  // 4. Customers (40) + Vendors (23) + Vendor Mirror Customer Docs
  const customerDocs = await Customer.insertMany(
    rawCustomers.map((c) => ({
      tenantId,
      header: {
        name: c.name,
        displayName: c.name,
        companyName: c.name,
        is_company: true,
        customerType: "business",
      },
      contact_details: {
        email: c.email,
        phone: c.phone,
      },
      address_tab: {
        type: "invoice",
        city: c.city,
        state_name: STATE_NAMES[c.stateCode] || c.stateCode,
        country_id: 104,
      },
      gstin: c.gstin,
      tags: [c.segment],
      sales_purchase_tab: {
        property_payment_term_id: `${c.paymentTermsDays} Days`,
      },
      accounting_tab: {
        property_account_receivable_id: arAccountId,
      },
      currency: "INR",
      openingBalance: rawOpening.receivables[c.id] || 0,
      customFields: {
        demoCode: c.id,
        segment: c.segment,
      },
      isActive: true,
      createdBy: adminUser._id,
    })),
  );
  const customerByCode = new Map<string, mongoose.Types.ObjectId>();
  const customerDocByCode = new Map<string, (typeof customerDocs)[number]>();
  customerDocs.forEach((doc, idx) => {
    const code = rawCustomers[idx].id;
    customerByCode.set(code, doc._id as mongoose.Types.ObjectId);
    customerDocByCode.set(code, doc);
  });

  const vendorDocs = await Vendor.insertMany(
    rawVendors.map((v) => ({
      tenantId,
      name: v.name,
      category: v.category,
      contactEmail: v.email,
      state: STATE_NAMES[v.stateCode] || v.stateCode,
      country: "India",
      paymentTerms: `${v.paymentTermsDays} Days`,
      isActive: true,
    })),
  );
  const vendorByCode = new Map<string, mongoose.Types.ObjectId>();
  vendorDocs.forEach((doc, idx) => vendorByCode.set(rawVendors[idx].id, doc._id as mongoose.Types.ObjectId));

  // Mirror vendors as Customer docs for Odoo-convention partnerId references on PurchaseOrder / Invoice / Journal lines
  const vendorPartnerDocs = await Customer.insertMany(
    rawVendors.map((v) => ({
      tenantId,
      header: {
        name: v.name,
        displayName: v.name,
        companyName: v.name,
        is_company: true,
        customerType: "business",
      },
      contact_details: {
        email: v.email,
      },
      address_tab: {
        type: "invoice",
        city: v.city,
        state_name: STATE_NAMES[v.stateCode] || v.stateCode,
        country_id: 104,
      },
      gstin: v.gstin,
      sales_purchase_tab: {
        property_payment_term_id: `${v.paymentTermsDays} Days`,
      },
      accounting_tab: {
        property_account_payable_id: apAccountId,
      },
      currency: "INR",
      openingBalance: rawOpening.payables[v.id] || 0,
      customFields: {
        migrationPartnerType: "vendor",
        vendorCode: v.id,
      },
      isActive: true,
      createdBy: adminUser._id,
    })),
  );
  const vendorPartnerByCode = new Map<string, mongoose.Types.ObjectId>();
  vendorPartnerDocs.forEach((doc, idx) =>
    vendorPartnerByCode.set(rawVendors[idx].id, doc._id as mongoose.Types.ObjectId),
  );

  // BankStatement lines (after partner maps so vendor/customer lines can link partnerId if identifiable)
  let bankRunning = rawBankStmt.openingBalance;
  const statementEndBalance = rawBankStmt.lines.reduce(
    (sum, line) => sum + (line.credit || 0) - (line.debit || 0),
    bankRunning,
  );
  await BankStatement.create({
    tenantId,
    header: {
      name: rawBankStmt.account,
      journalId: bankGlId,
      date: shiftIsoDate(company.anchorDate, shiftDays),
      balance_start: round2(rawBankStmt.openingBalance),
      balance_end_real: round2(statementEndBalance),
    },
    lineIds: rawBankStmt.lines.map((line) => ({
      date: shiftIsoDate(line.date, shiftDays),
      payment_ref: line.ref || line.narration,
      amount: round2((line.credit || 0) - (line.debit || 0)),
      isReconciled: Boolean(line.reconciled),
    })),
    status: DOCUMENT_STATUS.POSTED,
  });

  // 5. Warehouses (2) & Products (27)
  await Warehouse.insertMany(
    rawWarehouses.map((w) => ({
      tenantId,
      warehouseCode: w.code,
      name: w.name,
      location: "Coimbatore Plant",
      capacity: 100000,
      currentUtilization: 45000,
      type: "standard",
      status: ENTITY_STATUS.ACTIVE,
      createdBy: adminUser._id,
    })),
  );

  const incomeAccountId = accountByCode.get("410100");
  const cogsAccountId = accountByCode.get("510100");
  const productDocs = await Product.insertMany(
    rawItems.map((item) => {
      const costPrice = item.standardCost ?? round2((item.salePrice || 100) * 0.65);
      const listPrice = item.salePrice ?? round2(costPrice * 1.45);
      return {
        tenantId,
        allowNegativeStock: false,
        header: {
          name: item.name,
          sale_ok: item.type === "finished_good",
          purchase_ok: item.type !== "finished_good",
          can_be_expensed: item.type === "consumable",
        },
        tab_general_information: {
          type: "consu",
          invoice_policy: "order",
          list_price: listPrice,
          standard_price: costPrice,
          default_code: item.code,
          hsnSacCode: item.hsn,
          gstRate: item.gstRate,
          uom: item.uom,
          unit: item.uom,
        },
        tab_accounting: {
          cost_and_revenue: {
            property_account_income_id: incomeAccountId,
            property_account_expense_id: cogsAccountId,
          },
        },
        status: PRODUCT_STATUS.PUBLISHED,
        createdBy: adminUser._id,
      };
    }),
  );
  const productByCode = new Map<string, { id: mongoose.Types.ObjectId; item: RawItem }>();
  productDocs.forEach((doc, idx) =>
    productByCode.set(rawItems[idx].code, {
      id: doc._id as mongoose.Types.ObjectId,
      item: rawItems[idx],
    }),
  );

  // 6. BOMs (12) & Manufacturing Orders (361)
  const bomDocs = await BillOfMaterial.insertMany(
    rawBoms.map((b) => {
      const prod = productByCode.get(b.product);
      return {
        tenantId,
        header: {
          productId: prod?.id || productDocs[0]._id,
          bomType: "mrp",
          quantity: b.outputQty || 1,
          reference: b.id,
        },
        components_tab: b.components.map((c) => ({
          productId: productByCode.get(c.item)?.id || productDocs[0]._id,
          quantity: c.qty,
        })),
        active: true,
      };
    }),
  );
  const bomByProductCode = new Map<string, mongoose.Types.ObjectId>();
  bomDocs.forEach((doc, idx) =>
    bomByProductCode.set(rawBoms[idx].product, doc._id as mongoose.Types.ObjectId),
  );

  await ManufacturingOrder.insertMany(
    rawProductionOrders.map((mo) => {
      const prod = productByCode.get(mo.product);
      return {
        tenantId,
        header: {
          name: mo.number,
          productId: prod?.id || productDocs[0]._id,
          quantity: mo.qty,
          bomId: bomByProductCode.get(mo.product),
          scheduledDate: shiftIsoDate(mo.plannedStart, shiftDays),
          responsibleId: adminUser._id,
        },
        components_tab: [],
        status: mo.status === "done" ? DOCUMENT_STATUS.CLOSED : DOCUMENT_STATUS.POSTED,
        productionStatus:
          mo.status === "done"
            ? PRODUCTION_STATUS.FINISHED
            : PRODUCTION_STATUS.IN_PRODUCTION,
        finishedAt: mo.completed ? shiftIsoDate(mo.completed, shiftDays) : undefined,
      };
    }),
  );

  // 7. StockMoves (2,257) & Closing Stock Balances
  const stockMoveChunks = chunkArray(rawStockMoves, 500);
  const closingQtyByKey = new Map<
    string,
    { productId: mongoose.Types.ObjectId; warehouse: string; qty: number }
  >();

  for (const m of rawStockMoves) {
    const prod = productByCode.get(m.item);
    if (!prod) continue;
    const key = `${m.item}:::${m.warehouse}`;
    const entry = closingQtyByKey.get(key) || {
      productId: prod.id,
      warehouse: m.warehouse,
      qty: 0,
    };
    const absQty = Math.abs(m.qty);
    entry.qty = round2(entry.qty + (m.direction === "in" ? absQty : -absQty));
    closingQtyByKey.set(key, entry);
  }

  for (const chunk of stockMoveChunks) {
    await StockMove.insertMany(
      chunk.map((m) => {
        const prod = productByCode.get(m.item);
        const absQty = Math.abs(m.qty);
        const absValue = Math.abs(m.value);
        const unitCost = absQty > 0 ? round2(absValue / absQty) : prod?.item.standardCost || 0;
        const dt = shiftIsoDate(m.date, shiftDays);
        return {
          tenantId,
          reference: `${m.ref}/${m.item}`,
          moveType: m.direction === "in" ? "incoming" : "outgoing",
          sourceLocation: {
            warehouseName: m.direction === "in" ? "External / Production" : m.warehouse,
          },
          destinationLocation: {
            warehouseName: m.direction === "in" ? m.warehouse : "Customer / WIP",
          },
          scheduledDate: dt,
          effectiveDate: dt,
          lines: [
            {
              productId: prod?.id || productDocs[0]._id,
              productName: prod?.item.name || m.item,
              demand: absQty,
              done: absQty,
              uom: prod?.item.uom || "nos",
              unitCost,
              totalValue: round2(absValue),
            },
          ],
          moveStatus: STOCK_MOVE_STATUS.ACCOUNTING_CREATED,
          valuation: {
            method: "fifo",
            totalValue: round2(absValue),
            updatedAt: dt,
          },
          sourceDocument: m.ref,
          responsibleId: adminUser._id,
        };
      }),
    );
  }

  const stockRows = Array.from(closingQtyByKey.values())
    .filter((entry) => entry.qty > 0.0001)
    .map((entry) => ({
      tenantId,
      product: entry.productId,
      quantity: entry.qty,
      type: "in" as const,
      reference: "KAVERI-CLOSING",
      warehouse: entry.warehouse,
      isReserved: false,
      createdBy: adminUser._id,
    }));
  if (stockRows.length > 0) {
    await Stock.insertMany(stockRows);
  }

  // 8. Journal Entries (4,317 — chunked)
  const journalIdByCode = new Map<string, mongoose.Types.ObjectId>();
  for (const chunk of chunkArray(rawJournals, 500)) {
    const inserted = await JournalEntry.insertMany(
      chunk.map((jv) => {
        const amountUntaxed = round2(jv.lines.reduce((s, l) => s + (l.debit || 0), 0));
        return {
          tenantId,
          header: {
            name: jv.id,
            date: shiftIsoDate(jv.date, shiftDays),
            ref: jv.ref,
            journalType: mapJournalType(jv.type),
          },
          status: DOCUMENT_STATUS.POSTED,
          voucherStatus: DOCUMENT_STATUS.POSTED,
          totals: {
            currencyId: "INR",
            amountUntaxed,
            amountTax: 0,
            amountTotal: amountUntaxed,
          },
          lineIds: jv.lines.map((line) => {
            const partnerId = line.party
              ? customerByCode.get(line.party) || vendorPartnerByCode.get(line.party)
              : undefined;
            return {
              accountId: accountByCode.get(line.account) || accountDocs[0]._id,
              partnerId,
              label: jv.memo,
              debit: round2(line.debit || 0),
              credit: round2(line.credit || 0),
            };
          }),
          createdBy: adminUser._id,
        };
      }),
    );
    inserted.forEach((doc, idx) =>
      journalIdByCode.set(chunk[idx].id, doc._id as mongoose.Types.ObjectId),
    );
  }

  // 9. Quotes (548), Sales Orders (385), Deliveries (381)
  const quoteDocs = await SalesQuotation.insertMany(
    rawQuotes.map((q) => {
      const custId = customerByCode.get(q.customer) || customerDocs[0]._id;
      const taxableAmount = round2(q.lines.reduce((s, l) => s + l.qty * l.rate, 0));
      const statusMap: Record<string, string> = {
        sent: QUOTE_STATUS.SENT,
        won: QUOTE_STATUS.INVOICED,
        lost: QUOTE_STATUS.REJECTED,
        expired: QUOTE_STATUS.REJECTED,
      };
      return {
        tenantId,
        quoteNumber: q.number,
        customerId: custId,
        quoteDate: shiftIsoDate(q.date, shiftDays),
        expiryDate: shiftIsoDate(q.validUntil, shiftDays),
        lineItems: q.lines.map((l) => {
          const prod = productByCode.get(l.item);
          return {
            itemId: prod?.id,
            name: prod?.item.name || l.item,
            qty: l.qty,
            unit: prod?.item.uom || "nos",
            unitPrice: l.rate,
            taxRate: prod?.item.gstRate ?? 18,
            hsn: prod?.item.hsn,
            lineTotal: round2(l.qty * l.rate),
          };
        }),
        taxableAmount,
        totalAmount: round2(taxableAmount * 1.18),
        status: statusMap[q.status] || QUOTE_STATUS.SENT,
        createdBy: adminUser._id,
      };
    }),
  );
  const quoteByNumber = new Map<string, mongoose.Types.ObjectId>();
  quoteDocs.forEach((doc, idx) =>
    quoteByNumber.set(rawQuotes[idx].number, doc._id as mongoose.Types.ObjectId),
  );

  await SaleOrder.insertMany(
    rawSalesOrders.map((so) => {
      const custId = customerByCode.get(so.customer) || customerDocs[0]._id;
      const amountUntaxed = round2(so.lines.reduce((s, l) => s + l.qty * l.rate, 0));
      const amountTax = round2(amountUntaxed * 0.18);
      return {
        tenantId,
        header: {
          name: so.number,
          partnerId: custId,
          dateOrder: shiftIsoDate(so.date, shiftDays),
        },
        orderLines: so.lines.map((l) => {
          const prod = productByCode.get(l.item);
          return {
            productId: prod?.id,
            name: prod?.item.name || l.item,
            productQty: l.qty,
            priceUnit: l.rate,
            taxRate: prod?.item.gstRate ?? 18,
            hsn: prod?.item.hsn,
            priceSubtotal: round2(l.qty * l.rate),
          };
        }),
        otherInfo: {
          clientOrderRef: so.customerPO,
        },
        totals: {
          amountUntaxed,
          amountTax,
          amountTotal: round2(amountUntaxed + amountTax),
        },
        status: so.status === "invoiced" ? DOCUMENT_STATUS.CLOSED : DOCUMENT_STATUS.POSTED,
        q2cStatus: so.status === "invoiced" ? Q2C_STATUS.INVOICE_POSTED : Q2C_STATUS.FULFILLMENT,
        quoteId: so.quote ? quoteByNumber.get(so.quote) : undefined,
        quoteNumber: so.quote,
        createdBy: adminUser._id,
      };
    }),
  );

  await DeliveryChallan.insertMany(
    rawDeliveries.map((d) => {
      const custDoc = customerDocByCode.get(d.customer);
      return {
        tenantId,
        dcNumber: d.number,
        customer: custDoc?.header.name || d.customer,
        customerEmail: custDoc?.contact_details?.email,
        items: d.lines.map((l) => {
          const prod = productByCode.get(l.item);
          return {
            productId: prod?.id,
            description: prod?.item.name || l.item,
            quantity: l.qty,
            unit: prod?.item.uom || "nos",
          };
        }),
        deliveryAddress: custDoc?.address_tab?.city || "Coimbatore",
        vehicleNumber: d.vehicle,
        deliveryDate: shiftIsoString(d.date, shiftDays),
        status: "delivered" as const,
      };
    }),
  );

  // 10. SalesInvoices (422 + paid tracking via receipts + credit notes) & Payments (416)
  const receiptPaidByInvoice = new Map<string, number>();
  const receiptEventsByInvoice = new Map<
    string,
    Array<{ notes?: string; amount: number; date: Date; mode: string }>
  >();

  for (const r of rawReceipts) {
    const settled = round2(r.amount + (r.tdsDeducted || 0));
    receiptPaidByInvoice.set(r.invoice, round2((receiptPaidByInvoice.get(r.invoice) || 0) + settled));
    const list = receiptEventsByInvoice.get(r.invoice) || [];
    list.push({
      notes: r.number,
      amount: settled,
      date: shiftIsoDate(r.date, shiftDays),
      mode: r.mode,
    });
    receiptEventsByInvoice.set(r.invoice, list);
  }
  for (const cn of rawCreditNotes) {
    receiptPaidByInvoice.set(cn.invoice, round2((receiptPaidByInvoice.get(cn.invoice) || 0) + cn.total));
    const list = receiptEventsByInvoice.get(cn.invoice) || [];
    list.push({
      notes: `Credit Note ${cn.number}`,
      amount: round2(cn.total),
      date: shiftIsoDate(cn.date, shiftDays),
      mode: "Credit Note",
    });
    receiptEventsByInvoice.set(cn.invoice, list);
  }

  const yesterdayDate = new Date(yesterdayUtc);
  const salesInvoiceDocs = await SalesInvoice.insertMany(
    rawInvoices.map((inv) => {
      const custId = customerByCode.get(inv.customer) || customerDocs[0]._id;
      const paidAmt = receiptPaidByInvoice.get(inv.number) || 0;
      const residual = round2(inv.total - paidAmt);
      const dueShifted = shiftIsoDate(inv.dueDate, shiftDays);
      let status: string = SALES_INVOICE_STATUS.SAVED;
      if (residual <= 0.5) {
        status = SALES_INVOICE_STATUS.PAID;
      } else if (dueShifted.getTime() < yesterdayDate.getTime()) {
        status = SALES_INVOICE_STATUS.OVERDUE;
      } else if (paidAmt > 0.5) {
        status = SALES_INVOICE_STATUS.PARTIALLY_PAID;
      }
      const gstBreakup = [
        ...(inv.cgst > 0 ? [{ label: "CGST", amount: inv.cgst }] : []),
        ...(inv.sgst > 0 ? [{ label: "SGST", amount: inv.sgst }] : []),
        ...(inv.igst > 0 ? [{ label: "IGST", amount: inv.igst }] : []),
      ];
      return {
        tenantId,
        number: inv.number,
        type: "Regular",
        customerId: custId,
        invoiceDate: shiftIsoDate(inv.date, shiftDays),
        dueDate: dueShifted,
        reference: inv.delivery || inv.salesOrder,
        placeOfSupply: STATE_NAMES[inv.placeOfSupply] || inv.placeOfSupply,
        lineItems: inv.lines.map((l) => {
          const prod = l.item ? productByCode.get(l.item) : undefined;
          const taxAmount = round2((l.taxable * l.gstRate) / 100);
          return {
            itemId: prod?.id,
            name: prod?.item.name || l.description || l.item || `Line ${inv.number}`,
            description: l.description,
            qty: l.qty,
            unit: prod?.item.uom || "nos",
            unitPrice: l.rate,
            taxRate: l.gstRate,
            hsn: l.hsn,
            taxableValue: l.taxable,
            taxAmount,
            lineTotal: round2(l.taxable + taxAmount),
          };
        }),
        taxableAmount: inv.taxable,
        totalAmount: inv.total,
        taxes: {
          tds: 0,
          tcs: 0,
          gstBreakup,
        },
        payments: receiptEventsByInvoice.get(inv.number) || [],
        markedFullyPaid: residual <= 0.5,
        status,
        eInvoice: Boolean(inv.irn),
        notes: inv.irn ? `IRN: ${inv.irn}` : undefined,
        createdBy: adminUser._id,
      };
    }),
  );
  const salesInvoiceByNumber = new Map<string, mongoose.Types.ObjectId>();
  salesInvoiceDocs.forEach((doc, idx) =>
    salesInvoiceByNumber.set(rawInvoices[idx].number, doc._id as mongoose.Types.ObjectId),
  );

  // Back-link SalesInvoices onto their SaleOrders & SalesQuotations so Q2C pipeline never auto-spawns duplicate invoices
  const soByName = new Map<string, RawSaleOrder>(rawSalesOrders.map((s) => [s.number, s]));
  const orderLinkOps: any[] = [];
  const quoteLinkOps: any[] = [];
  rawInvoices.forEach((inv, idx) => {
    const invId = salesInvoiceDocs[idx]._id;
    if (inv.salesOrder) {
      orderLinkOps.push({
        updateOne: {
          filter: { tenantId, "header.name": inv.salesOrder },
          update: {
            $addToSet: { salesInvoiceIds: invId },
            $set: { invoiceNumber: inv.number, invoicingStatus: "invoiced" },
          },
        },
      });
      const matchingSo = soByName.get(inv.salesOrder);
      if (matchingSo?.quote) {
        quoteLinkOps.push({
          updateOne: {
            filter: { tenantId, quoteNumber: matchingSo.quote },
            update: { $set: { convertedInvoiceId: invId } },
          },
        });
      }
    }
  });
  if (orderLinkOps.length > 0) {
    await SaleOrder.bulkWrite(orderLinkOps, { ordered: false });
  }
  if (quoteLinkOps.length > 0) {
    await SalesQuotation.bulkWrite(quoteLinkOps, { ordered: false });
  }

  // Payment receipts (416)
  await Payment.insertMany(
    rawReceipts.map((r) => {
      const custId = customerByCode.get(r.customer) || customerDocs[0]._id;
      const invId = salesInvoiceByNumber.get(r.invoice);
      return {
        tenantId,
        paymentNumber: r.number,
        customerId: custId,
        paymentDate: shiftIsoDate(r.date, shiftDays),
        amountReceived: r.amount,
        mode: r.mode,
        depositToAccountId: bankGlId,
        reference: r.invoice,
        taxDeducted: Boolean(r.tdsDeducted && r.tdsDeducted > 0),
        tdsAmount: r.tdsDeducted || 0,
        allocations: invId ? [{ invoiceId: invId, amount: round2(r.amount + (r.tdsDeducted || 0)) }] : [],
        status: PAYMENT_STATUS.PAID,
        paymentType: PAYMENT_TYPE.INVOICE_PAYMENT,
        createdBy: adminUser._id,
      };
    }),
  );

  // 11. Purchase Orders (342) & Vendor Bills (`Invoice` moveType="in_invoice", 843)
  await PurchaseOrder.insertMany(
    rawPurchaseOrders.map((po) => {
      const partnerId = vendorPartnerByCode.get(po.vendor) || vendorPartnerDocs[0]._id;
      const vendorId = vendorByCode.get(po.vendor);
      const amountUntaxed = round2(po.lines.reduce((s, l) => s + l.qty * l.rate, 0));
      const amountTax = round2(amountUntaxed * 0.18);
      return {
        tenantId,
        name: po.number,
        partnerId,
        vendorId,
        dateOrder: shiftIsoDate(po.date, shiftDays),
        orderLines: po.lines.map((l) => {
          const prod = productByCode.get(l.item);
          return {
            productId: prod?.id,
            name: prod?.item.name || l.item,
            productQty: l.qty,
            receivedQty: l.qty,
            billedQty: l.qty,
            priceUnit: l.rate,
            priceSubtotal: round2(l.qty * l.rate),
          };
        }),
        totals: {
          amountUntaxed,
          amountTax,
          amountTotal: round2(amountUntaxed + amountTax),
        },
        status: DOCUMENT_STATUS.CLOSED,
        createdBy: adminUser._id,
      };
    }),
  );

  const vpayByBill = new Map<string, number>();
  for (const vp of rawVendorPayments) {
    vpayByBill.set(vp.bill, round2((vpayByBill.get(vp.bill) || 0) + vp.amount));
  }
  await Invoice.insertMany(
    rawBills.map((b) => {
      const partnerId = vendorPartnerByCode.get(b.vendor) || vendorPartnerDocs[0]._id;
      const vendorId = vendorByCode.get(b.vendor);
      const paid = vpayByBill.get(b.number) || 0;
      const residual = Math.max(0, round2(b.payable - paid));
      const paymentState =
        residual <= 0.5
          ? PAYMENT_STATE.PAID
          : paid > 0.5
            ? PAYMENT_STATE.PARTIAL
            : PAYMENT_STATE.NOT_PAID;
      return {
        tenantId,
        name: b.number,
        partnerId,
        vendorId,
        migrationVendorSourceId: b.vendor,
        migrationOriginalBillNumber: b.vendorBillNo,
        invoiceDate: shiftIsoDate(b.date, shiftDays),
        dueDate: shiftIsoDate(b.dueDate, shiftDays),
        state: DOCUMENT_STATUS.POSTED,
        moveType: "in_invoice",
        poReference: b.purchaseOrder || undefined,
        invoiceLines: b.lines.map((l) => ({
          name: l.description,
          quantity: 1,
          priceUnit: l.taxable,
          priceSubtotal: l.taxable,
          taxRate: l.gstRate,
          accountId: accountByCode.get(l.account),
        })),
        currencyId: "INR",
        payableAccountId: apAccountId,
        amountUntaxed: b.taxable,
        amountTax: round2(b.cgst + b.sgst + b.igst),
        gstInputEligible: true,
        amountTotal: b.total,
        amountResidual: residual,
        paymentState,
        poMatchType: b.purchaseOrder ? "3_way" : "2_way",
        poMatchStatus: b.purchaseOrder ? "matched" : "pending",
        createdBy: adminUser._id,
      };
    }),
  );

  // 12. HR: Employees (44), Payroll Runs (24 + payslips 954), LeaveRequests (942), Attendance (23,965)
  const empDocs = await Employee.insertMany(
    rawEmployees.map((e, idx) => {
      const parts = e.name.trim().split(/\s+/);
      const firstName = parts[0] || e.name;
      const lastName = parts.slice(1).join(" ") || "Staff";
      const basic = round2(e.monthlyGross * 0.5);
      const hra = round2(e.monthlyGross * 0.2);
      const specialAllowance = round2(e.monthlyGross - basic - hra);
      return {
        tenantId,
        employeeCode: e.id,
        firstName,
        lastName,
        email: e.email,
        phone: `+91 98400 ${String(10010 + idx).padStart(5, "0")}`,
        department: e.department,
        designation: e.designation,
        dateOfJoining: shiftIsoDate(e.dateOfJoining, shiftDays),
        lifecycleStatus: e.dateOfExit ? "exited" : "active",
        exitDetails: e.dateOfExit
          ? { lastWorkingDate: shiftIsoDate(e.dateOfExit, shiftDays) }
          : undefined,
        status: e.dateOfExit ? ENTITY_STATUS.INACTIVE : ENTITY_STATUS.ACTIVE,
        salary: {
          basic,
          hra,
          da: 0,
          specialAllowance,
          grossSalary: e.monthlyGross,
          deductions: {
            pf: round2(Math.min(basic * 0.12, 1800)),
            esi: e.monthlyGross <= 21000 ? round2(e.monthlyGross * 0.0075) : 0,
            professionalTax: 208,
            tds: 0,
            otherDeductions: 0,
          },
          netSalary: round2(e.monthlyGross - 1500),
          currency: "INR",
        },
        bankDetails: {
          bankName: "HDFC Bank",
          accountNumber: e.bank,
        },
        createdBy: adminUser._id,
      };
    }),
  );
  const empByCode = new Map<string, (typeof empDocs)[number]>();
  empDocs.forEach((doc, idx) => empByCode.set(rawEmployees[idx].id, doc));

  const slipsByRun = new Map<string, RawPayslip[]>();
  for (const s of rawPayslips) {
    const arr = slipsByRun.get(s.run) || [];
    arr.push(s);
    slipsByRun.set(s.run, arr);
  }
  await Payroll.insertMany(
    rawPayrollRuns.map((pr) => {
      const [yStr, mStr] = pr.month.split("-");
      const origY = Number(yStr);
      const origM = Number(mStr);
      const startIso = `${yStr}-${mStr}-01`;
      const endDateRaw = new Date(Date.UTC(origY, origM, 0));
      const endIso = endDateRaw.toISOString().slice(0, 10);
      const shiftedStart = shiftIsoDate(startIso, shiftDays);
      const shiftedEnd = shiftIsoDate(endIso, shiftDays);
      const lineSlips = (slipsByRun.get(pr.number) || []).map((s) => {
        const emp = empByCode.get(s.employee);
        return {
          employeeId: emp?._id || empDocs[0]._id,
          employeeCode: s.employee,
          employeeName: emp ? `${emp.firstName} ${emp.lastName}` : s.employee,
          basic: s.basic,
          hra: s.hra,
          da: 0,
          specialAllowance: s.special,
          grossSalary: s.gross,
          deductions: {
            pf: s.pfEmployee,
            esi: s.esiEmployee,
            professionalTax: s.professionalTax,
            tds: s.tds,
            otherDeductions: 0,
            totalDeductions: round2(
              s.pfEmployee + s.esiEmployee + s.professionalTax + s.tds,
            ),
          },
          netSalary: s.net,
          daysWorked: s.paidDays,
          daysAbsent: s.lopDays,
        };
      });
      return {
        tenantId,
        payrollCode: pr.number,
        payrollPeriod: {
          month: shiftedStart.getUTCMonth() + 1,
          year: shiftedStart.getUTCFullYear(),
          startDate: shiftedStart,
          endDate: shiftedEnd,
        },
        lineItems: lineSlips,
        totals: {
          totalGross: pr.gross,
          totalDeductions: round2(pr.gross - pr.net),
          totalNet: pr.net,
          currency: "INR",
        },
        status:
          pr.status === "paid"
            ? PAYROLL_STATUS.POSTED_TO_GL
            : PAYROLL_STATUS.APPROVED,
        disbursedAt: pr.paidOn ? shiftIsoDate(pr.paidOn, shiftDays) : undefined,
        createdBy: adminUser._id,
      };
    }),
  );

  await LeaveRequest.insertMany(
    rawLeaves.map((lv) => {
      const emp = empByCode.get(lv.employee);
      return {
        tenantId,
        employeeId: emp?._id || empDocs[0]._id,
        leaveType: lv.type.toLowerCase() as "casual" | "sick" | "earned" | "unpaid",
        startDate: shiftIsoDate(lv.from, shiftDays),
        endDate: shiftIsoDate(lv.to, shiftDays),
        totalDays: Math.max(0.5, lv.days || 1),
        reason: lv.reason || "Personal",
        status: lv.status as "pending" | "approved" | "rejected" | "cancelled",
        createdBy: adminUser._id,
      };
    }),
  );

  // Chunked attendance bulk insert (23,965 rows)
  const attStatusSet = new Set([
    "present",
    "absent",
    "half-day",
    "on-leave",
    "holiday",
    "week-off",
  ]);
  for (const chunk of chunkArray(rawAttendance.rows, 5000)) {
    await Attendance.insertMany(
      chunk.map(([empCode, dateStr, rawStatus, inTime, outTime]) => {
        const emp = empByCode.get(empCode);
        const dt = shiftIsoDate(dateStr, shiftDays);
        const ymd = dt.toISOString().slice(0, 10);
        const status = attStatusSet.has(rawStatus)
          ? (rawStatus as "present" | "absent" | "half-day" | "on-leave")
          : "present";
        const checkIn = inTime ? new Date(`${ymd}T${inTime}:00+05:30`) : undefined;
        const checkOut = outTime ? new Date(`${ymd}T${outTime}:00+05:30`) : undefined;
        const hoursWorked =
          checkIn && checkOut
            ? round2((checkOut.getTime() - checkIn.getTime()) / 3_600_000)
            : 0;
        return {
          tenantId,
          employeeId: emp?._id || empDocs[0]._id,
          date: dt,
          checkIn,
          checkOut,
          hoursWorked: Math.max(0, hoursWorked),
          status,
          isLocked: true,
          createdBy: adminUser._id,
        };
      }),
    );
  }

  // 13. Fixed Assets (8) & Expense Claims (307)
  const depAccId = accountByCode.get("129100") || accountDocs[0]._id;
  await Asset.insertMany(
    rawAssets.map((fa) => ({
      tenantId,
      name: `${fa.id} · ${fa.name}`,
      purchaseDate: shiftIsoDate(fa.acquired, shiftDays),
      originalValue: fa.cost,
      salvageValue: round2(fa.cost * 0.05),
      method: fa.method === "WDV" ? "degressive" : "linear",
      durationYears: Math.max(1, Math.round(100 / Math.max(1, fa.ratePct))),
      accounts: {
        assetAccountId: accountByCode.get(fa.account) || accountDocs[0]._id,
        depreciationAccountId: depAccId,
      },
      status: DOCUMENT_STATUS.POSTED,
    })),
  );

  await Expense.insertMany(
    rawExpenses.map((ex) => {
      const emp = empByCode.get(ex.employee);
      const empLabel = emp ? `${emp.firstName} ${emp.lastName}` : ex.employee;
      return {
        tenantId,
        description: `${ex.number} · ${ex.category} (${empLabel})`,
        category: ex.category,
        total: ex.amount,
        taxAmount: 0,
        isTaxIncluded: false,
        employeeId: adminUser._id,
        paidBy: "employee",
        expenseDate: shiftIsoDate(ex.date, shiftDays),
        accountId: accountByCode.get(ex.account) || accountDocs[0]._id,
        status:
          ex.status === "reimbursed"
            ? DOCUMENT_STATUS.POSTED
            : DOCUMENT_STATUS.APPROVED,
        notes: ex.receipt ? "Receipt attached" : "Pending receipt",
      };
    }),
  );

  // 14. CRM & Projects & Tasks
  const crmAccountDocs = await CrmAccount.insertMany(
    rawCustomers.map((c) => ({
      tenantId,
      company_name: c.name,
      type: "Customer",
      industry: c.segment,
      billing_address: `${c.city}, ${STATE_NAMES[c.stateCode] || c.stateCode}, India`,
      tax_id: c.gstin,
      status: "Active",
      segment: "Recurring",
      owner_id: adminUser._id,
      createdBy: adminUser._id,
    })),
  );

  const leadStatusMap: Record<string, string> = {
    new: "New",
    contacted: "Connected",
    qualified: "Qualified",
    unqualified: "Disqualified",
  };
  const leadDocs = await CrmLead.insertMany(
    rawLeads.map((l) => ({
      tenantId,
      lead_name: l.contact,
      company_name: l.company,
      location: l.city,
      source: l.source === "Cold call" ? "Outbound Calling" : "Referral",
      owner_id: adminUser._id,
      status: leadStatusMap[l.status] || "New",
      createdBy: adminUser._id,
      createdAt: shiftIsoDate(l.createdOn, shiftDays),
    })),
  );
  const leadByCode = new Map<string, mongoose.Types.ObjectId>();
  leadDocs.forEach((doc, idx) => leadByCode.set(rawLeads[idx].id, doc._id as mongoose.Types.ObjectId));

  const oppStageMap: Record<string, string> = {
    qualification: "Discovery",
    proposal: "Proposal Sent",
    negotiation: "Negotiation",
    won: "Closed Won",
    lost: "Closed Lost",
  };
  const oppDocs = await CrmOpportunity.insertMany(
    rawOpportunities.map((o, idx) => ({
      tenantId,
      deal_name: o.name,
      account_id: crmAccountDocs[idx % crmAccountDocs.length]._id,
      owner_id: adminUser._id,
      stage: oppStageMap[o.stage] || "Discovery",
      probability: o.probability,
      amount: o.value,
      expected_close_date: shiftIsoDate(o.expectedClose, shiftDays),
      lead_id: leadByCode.get(o.lead),
      createdBy: adminUser._id,
    })),
  );
  const oppByCode = new Map<string, mongoose.Types.ObjectId>();
  oppDocs.forEach((doc, idx) =>
    oppByCode.set(rawOpportunities[idx].id, doc._id as mongoose.Types.ObjectId),
  );

  const actTypeMap: Record<string, string> = {
    call: "Call",
    email: "Email",
    meeting: "Meeting",
  };
  await CrmActivity.insertMany(
    rawActivities.map((a) => ({
      tenantId,
      type: actTypeMap[a.type] || "Call",
      subject: a.note.slice(0, 120) || `Follow-up (${a.related})`,
      description: a.note,
      performed_by_id: adminUser._id,
      participants: [],
      activity_date: shiftIsoDate(a.date, shiftDays),
      linked_lead_id: a.related.startsWith("LEAD-") ? leadByCode.get(a.related) : undefined,
      linked_opportunity_id: a.related.startsWith("OPP-") ? oppByCode.get(a.related) : undefined,
      createdBy: adminUser._id,
    })),
  );

  const projectDocs = await Project.insertMany(
    rawProjects.map((p) => ({
      tenantId,
      name: `${p.id} · ${p.name}`,
      status:
        p.status === "done" ? PROJECT_STATUS.COMPLETED : PROJECT_STATUS.ACTIVE,
      startDate: shiftIsoDate(p.start, shiftDays),
      dueDate: shiftIsoDate(p.end, shiftDays),
      progress: p.status === "done" ? 100 : 65,
      ownerId: adminUser._id,
      createdBy: adminUser._id,
    })),
  );
  const projectByCode = new Map<string, mongoose.Types.ObjectId>();
  projectDocs.forEach((doc, idx) =>
    projectByCode.set(rawProjects[idx].id, doc._id as mongoose.Types.ObjectId),
  );

  const taskStatusMap: Record<string, string> = {
    done: TASK_STATUS.DONE,
    in_progress: TASK_STATUS.IN_PROGRESS,
    todo: TASK_STATUS.TODO,
  };
  await Task.insertMany(
    rawTasks.map((t) => ({
      tenantId,
      title: t.title,
      description: `Project ${t.project}`,
      status: taskStatusMap[t.status] || TASK_STATUS.TODO,
      priority: "medium",
      dueDate: shiftIsoDate(t.dueDate, shiftDays),
      createdBy: adminUser._id,
    })),
  );

  // 15. Pending Actions -> AiWorkflowRun + AiAttentionItem (includes VEN-023 ₹4.8L held payment)
  const demoRun = await AiWorkflowRun.create({
    tenantId,
    workflowId: "demo_finance_ops",
    workflowVersion: "1.0.0",
    entityId: tenantId,
    status: AI_RUN_STATUS.COMPLETED,
    autonomyApplied: AI_AUTONOMY_LEVEL.RECOMMEND,
    summary: "Daily Kaveri Finance Operations Sweep",
    findings: [],
    metrics: {
      scanned: rawInvoices.length + rawBills.length + rawBankStmt.lines.length,
      matched: rawBankStmt.lines.filter((l) => l.reconciled).length,
      exceptions: rawPendingActions.length,
      autoActioned: 37,
      policy_overrides: 0,
    },
    startedAt: new Date(yesterdayUtc),
    finishedAt: new Date(yesterdayUtc),
  });

  await AiAttentionItem.insertMany(
    rawPendingActions.map((pa, idx) => ({
      tenantId,
      workflowId: pa.type,
      runId: demoRun._id,
      priority:
        pa.type === "payment_approval"
          ? AI_ATTENTION_PRIORITY.HIGH
          : pa.type === "dunning"
            ? AI_ATTENTION_PRIORITY.HIGH
            : AI_ATTENTION_PRIORITY.MEDIUM,
      what:
        pa.vendor === "VEN-023"
          ? "Approve payment ₹4,80,000 to Coimbatore Heat Treaters LLP (VEN-023)"
          : pa.reason,
      why: pa.reason,
      evidence: pa.vendor
        ? [{ kind: "record", ref: pa.vendor, label: "Vendor VEN-023 · Coimbatore Heat Treaters LLP" }]
        : [],
      proposedAction:
        pa.type === "payment_approval" ? "Approve held payment" : "Review & resolve",
      impactAmount: pa.amount,
      owner: adminUser._id,
      oneClickActions:
        pa.type === "payment_approval"
          ? [
              {
                label: "Approve payment",
                tool: "approve_demo_payment",
                args: { vendorCode: pa.vendor || "VEN-023", amount: pa.amount || 480000 },
              },
            ]
          : [],
      status: AI_ATTENTION_STATUS.OPEN,
      dedupeKey: `demo-${pa.type}-${idx}`,
    })),
  );

  // 16. Verify Trial Balance matches expected_trial_balance.json[-1]
  const codeByAccountId = new Map<string, string>();
  accountDocs.forEach((doc) => {
    if (doc.code) codeByAccountId.set(String(doc._id), doc.code);
  });
  const trialBalanceMismatches: Array<{
    code: string;
    actual: number;
    expected: number;
  }> = [];
  let trialBalanceAccountsChecked = 0;

  if (shouldVerify) {
    const agg = await JournalEntry.aggregate<{
      _id: mongoose.Types.ObjectId;
      debit: number;
      credit: number;
    }>([
      { $match: { tenantId, status: DOCUMENT_STATUS.POSTED } },
      { $unwind: "$lineIds" },
      {
        $group: {
          _id: "$lineIds.accountId",
          debit: { $sum: "$lineIds.debit" },
          credit: { $sum: "$lineIds.credit" },
        },
      },
    ]);
    const actualByCode = new Map<string, number>();
    for (const row of agg) {
      const code = codeByAccountId.get(String(row._id));
      if (!code) continue;
      actualByCode.set(code, round2(row.debit - row.credit));
    }
    const expectedClosing = rawExpectedTb[rawExpectedTb.length - 1]?.accounts || {};
    const allCodes = new Set([...actualByCode.keys(), ...Object.keys(expectedClosing)]);
    for (const code of allCodes) {
      trialBalanceAccountsChecked += 1;
      const actual = round2(actualByCode.get(code) || 0);
      const expected = round2(expectedClosing[code] || 0);
      if (Math.abs(actual - expected) > 0.02) {
        trialBalanceMismatches.push({ code, actual, expected });
      }
    }
    if (trialBalanceMismatches.length > 0) {
      throw new Error(
        `Trial balance verification failed on ${trialBalanceMismatches.length} accounts: ${JSON.stringify(
          trialBalanceMismatches.slice(0, 5),
        )}`,
      );
    }
  }

  return {
    tenantId,
    datasetDir: dataDir,
    shiftDays,
    counts: {
      accounts: accountDocs.length,
      customers: customerDocs.length,
      vendors: vendorDocs.length,
      products: productDocs.length,
      warehouses: rawWarehouses.length,
      journals: rawJournals.length,
      quotes: rawQuotes.length,
      salesOrders: rawSalesOrders.length,
      deliveries: rawDeliveries.length,
      salesInvoices: rawInvoices.length,
      payments: rawReceipts.length,
      purchaseOrders: rawPurchaseOrders.length,
      vendorBills: rawBills.length,
      productionOrders: rawProductionOrders.length,
      stockMoves: rawStockMoves.length,
      employees: empDocs.length,
      payrollRuns: rawPayrollRuns.length,
      leaves: rawLeaves.length,
      attendance: rawAttendance.rows.length,
      bankStatementLines: rawBankStmt.lines.length,
      assets: rawAssets.length,
      expenses: rawExpenses.length,
      crmLeads: rawLeads.length,
      crmOpportunities: rawOpportunities.length,
      crmActivities: rawActivities.length,
      projects: rawProjects.length,
      tasks: rawTasks.length,
      pendingActions: rawPendingActions.length,
    },
    trialBalanceAccountsChecked,
    trialBalanceMismatches,
  };
}
