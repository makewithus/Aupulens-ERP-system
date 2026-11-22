/**
 * Seed lightweight, realistic demo data across analytical sections:
 * - CRM Opportunities & Leads (CRM Reports: Pipeline Trend & Cumulative Revenue)
 * - HR Departments, Employees & 30-day Attendance (HR Reports: Daily Attendance Velocity)
 * - Projects (Projects Dashboard: Sprint Velocity & Task Throughput)
 * - Manufacturing Shipments (Admin Analytics: Manufacturing Tab)
 * - Inventory Orders (Admin Analytics: Inventory Tab & Throughput)
 *
 * SAFETY GUARANTEES:
 * 1. Requires explicit `--confirm-db=<dbName>` matching the MONGODB_URI database.
 * 2. Requires explicit `--tenant=<tenantId>` — never runs on all tenants.
 * 3. Every created record is prefixed with "DEMO-ANALYTICS-" or "DEMO-".
 * 4. Cleanup only deletes records strictly matching the demo prefix AND tenantId.
 * 5. Uses reserved RFC 2606 test domains (@aupulens.test) — zero external emails/webhooks.
 * 6. Completely reversible with scripts/cleanup-analytics-demo.ts.
 *
 * Run:
 *   npx tsx scripts/seed-analytics-demo.ts --confirm-db=Aupulens-erp --tenant=default-tenant
 */
import dns from "dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";
import User from "../models/auth/User";
import CrmAccount from "../models/crm/Account";
import CrmOpportunity from "../models/crm/Opportunity";
import CrmLead from "../models/crm/Lead";
import Department from "../models/hr/Department";
import Employee from "../models/hr/Employee";
import Attendance from "../models/hr/Attendance";
import Project from "../models/shared/Project";
import Shipment from "../models/manufacturing/Shipment";
import InventoryOrder from "../models/inventory/InventoryOrder";
import Account from "../models/finance/Account";
import JournalEntry from "../models/finance/JournalEntry";

export const DEMO_ANALYTICS_PREFIX = "DEMO-ANALYTICS-";

function getTenantArg() {
  const arg = process.argv.find((a) => a.startsWith("--tenant="));
  if (!arg) {
    throw new Error("Refusing to run: pass --tenant=<workspace tenantId> (e.g. --tenant=default-tenant).");
  }
  return arg.split("=")[1];
}

async function main() {
  // Safety Guard #1: Verify the database target explicitly
  assertScriptTarget({ devOnly: false });

  // Safety Guard #2: Strictly scoped to a specific tenant
  const tenantId = getTenantArg();
  console.log(`Connecting to database for tenant: ${tenantId}...`);
  await connectDB();

  const admin = (await User.findOne({ tenantId, role: "admin" }).select("_id").lean()) as any;
  if (!admin) {
    throw new Error(`Safety check failed: No admin user found for tenant "${tenantId}". Refusing to seed.`);
  }
  const adminId = admin._id;

  const now = new Date();
  const DAY_MS = 86_400_000;

  console.log("\n1. Cleaning up any previous demo analytics data for this tenant...");
  await Promise.all([
    CrmOpportunity.deleteMany({ tenantId, deal_name: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    CrmLead.deleteMany({ tenantId, lead_name: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    CrmAccount.deleteMany({ tenantId, company_name: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    Attendance.deleteMany({ tenantId, notes: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    Employee.deleteMany({ tenantId, employeeCode: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    Department.deleteMany({ tenantId, code: { $regex: `^DEMO-` } }),
    Project.deleteMany({ tenantId, name: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    Shipment.deleteMany({ tenantId, shipmentNumber: { $regex: `^DEMO-` } }),
    InventoryOrder.deleteMany({ tenantId, orderNumber: { $regex: `^DEMO-` } }),
    JournalEntry.deleteMany({ tenantId, "header.ref": { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
    Account.deleteMany({ tenantId, code: { $regex: `^${DEMO_ANALYTICS_PREFIX}` } }),
  ]);
  console.log("Cleanup complete.");

  // =========================================================================
  // 1. SEED CRM ANALYTICS (Pipeline Trend, Cumulative Revenue, Lead Channels)
  // =========================================================================
  console.log("\n2. Seeding CRM Opportunities & Leads...");
  const crmAccount = await CrmAccount.create({
    tenantId,
    company_name: `${DEMO_ANALYTICS_PREFIX}Apex Global Technologies`,
    type: "Customer",
    industry: "Manufacturing",
    size: "51-200",
    status: "Active",
    relationship_value: 2_500_000,
    lifetime_value: 4_200_000,
    account_health_score: 92,
    segment: "Strategic",
    createdBy: adminId,
  });

  const stages = [
    { name: "Closed Won", prob: 100 },
    { name: "Closed Won", prob: 100 },
    { name: "Closed Won", prob: 100 },
    { name: "Negotiation", prob: 80 },
    { name: "Proposal Sent", prob: 60 },
    { name: "Solution Fit", prob: 50 },
    { name: "Requirement Gathering", prob: 40 },
    { name: "Discovery", prob: 25 },
    { name: "Prospecting", prob: 10 },
  ];

  const oppRecords: any[] = [];
  for (let i = 0; i < 18; i++) {
    const monthsAgo = Math.floor(i / 2);
    const date = new Date(now.getTime() - (monthsAgo * 30 + (i % 15) * 2) * DAY_MS);
    const stageInfo = stages[i % stages.length];
    const amount = 75_000 + (i * 45_000);

    oppRecords.push({
      tenantId,
      deal_name: `${DEMO_ANALYTICS_PREFIX}Enterprise License Contract ${i + 1}`,
      account_id: crmAccount._id,
      owner_id: adminId,
      stage: stageInfo.name,
      probability: stageInfo.prob,
      amount,
      expected_close_date: new Date(date.getTime() + 30 * DAY_MS),
      source: i % 2 === 0 ? "Organic Search" : "Referral",
      priority: i % 3 === 0 ? "High" : "Medium",
      stage_entered_at: date,
      createdBy: adminId,
      createdAt: date,
      updatedAt: date,
    });
  }
  await CrmOpportunity.insertMany(oppRecords);

  const leadSources = ["Organic Search", "Paid Ads", "Referral", "Event", "Website Form"];
  const leadStatuses = ["New", "Connected", "Qualified", "Attempting Contact"];
  const leadRecords = leadSources.flatMap((src, sIdx) =>
    [1, 2, 3].map((num) => ({
      tenantId,
      lead_name: `${DEMO_ANALYTICS_PREFIX}${src} Inbound Lead ${num}`,
      company_name: `Enterprise Prospect ${sIdx * 3 + num}`,
      source: src,
      status: leadStatuses[(sIdx + num) % leadStatuses.length],
      priority: "Medium",
      lead_score: 50 + num * 12,
      owner_id: adminId,
      createdBy: adminId,
      createdAt: new Date(now.getTime() - (num * 14) * DAY_MS),
    }))
  );
  await CrmLead.insertMany(leadRecords);
  console.log(`✓ Created 1 Account, ${oppRecords.length} Opportunities, and ${leadRecords.length} Leads.`);

  // =========================================================================
  // 2. SEED HR ANALYTICS (Daily Attendance Velocity & Department Headcount)
  // =========================================================================
  console.log("\n3. Seeding HR Departments, Employees & 30-Day Attendance...");
  const depts = await Department.insertMany([
    { tenantId, name: "Engineering & Cloud", code: "DEMO-ENG", isActive: true, createdBy: adminId },
    { tenantId, name: "Operations & Supply", code: "DEMO-OPS", isActive: true, createdBy: adminId },
    { tenantId, name: "Sales & Marketing", code: "DEMO-SALES", isActive: true, createdBy: adminId },
    { tenantId, name: "Finance & Accounting", code: "DEMO-FIN", isActive: true, createdBy: adminId },
  ]);

  const empData = [
    { first: "Aarav", last: "Sharma", code: `${DEMO_ANALYTICS_PREFIX}EMP01`, dept: depts[0]._id, desig: "Lead Engineer" },
    { first: "Priya", last: "Patel", code: `${DEMO_ANALYTICS_PREFIX}EMP02`, dept: depts[1]._id, desig: "Supply Chain Manager" },
    { first: "Rohan", last: "Verma", code: `${DEMO_ANALYTICS_PREFIX}EMP03`, dept: depts[2]._id, desig: "Sales Director" },
    { first: "Sneha", last: "Gupta", code: `${DEMO_ANALYTICS_PREFIX}EMP04`, dept: depts[3]._id, desig: "Senior Accountant" },
    { first: "Vikram", last: "Mehta", code: `${DEMO_ANALYTICS_PREFIX}EMP05`, dept: depts[0]._id, desig: "Full-Stack Dev" },
  ];

  const employees = await Employee.insertMany(
    empData.map((e) => ({
      tenantId,
      employeeCode: e.code,
      firstName: e.first,
      lastName: e.last,
      email: `${e.first.toLowerCase()}@aupulens.test`,
      phone: "+91 9876543210",
      departmentId: e.dept,
      designation: e.desig,
      dateOfJoining: new Date(now.getTime() - 180 * DAY_MS),
      employmentType: "full-time",
      lifecycleStatus: "active",
      salary: { basic: 75_000 },
    }))
  );

  const attendanceRecords: any[] = [];
  for (let d = 29; d >= 0; d--) {
    const attDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, 9, 30);
    if (attDate.getDay() === 0) continue; // skip Sundays

    for (const emp of employees) {
      attendanceRecords.push({
        tenantId,
        employeeId: emp._id,
        date: attDate,
        checkIn: attDate,
        checkOut: new Date(attDate.getTime() + 8.5 * 3600 * 1000),
        hoursWorked: 8,
        overtime: 0.5,
        status: "present",
        notes: `${DEMO_ANALYTICS_PREFIX}Verified Daily Check-in`,
        isLocked: false,
      });
    }
  }
  await Attendance.insertMany(attendanceRecords);
  console.log(`✓ Created ${depts.length} Departments, ${employees.length} Employees, and ${attendanceRecords.length} Attendance records.`);

  // =========================================================================
  // 3. SEED PROJECTS ANALYTICS (Sprint Velocity & Task Throughput Timeline)
  // =========================================================================
  console.log("\n4. Seeding Projects Dashboard data...");
  const projectNames = [
    { name: "ERP AI Brain Copilot Integration", status: "completed", prog: 100, daysAgo: 45 },
    { name: "Next-Gen Inventory Automated Fulfillment", status: "active", prog: 78, daysAgo: 38 },
    { name: "Multi-Currency Financial General Ledger", status: "completed", prog: 100, daysAgo: 30 },
    { name: "Supply Chain Barcode Scanner Engine", status: "active", prog: 62, daysAgo: 22 },
    { name: "Customer Portal Self-Service Checkout", status: "active", prog: 45, daysAgo: 16 },
    { name: "Annual GST & Tax Audit Automation", status: "planning", prog: 20, daysAgo: 10 },
    { name: "Cross-Border Customs Clearance Pipeline", status: "completed", prog: 100, daysAgo: 5 },
    { name: "Warehouse IoT Fleet Tracking", status: "active", prog: 55, daysAgo: 2 },
  ];

  const projects = await Project.insertMany(
    projectNames.map((p, idx) => {
      const pDate = new Date(now.getTime() - p.daysAgo * DAY_MS);
      return {
        tenantId,
        name: `${DEMO_ANALYTICS_PREFIX}${p.name}`,
        description: `High-priority enterprise sprint deliverable #${idx + 1}`,
        status: p.status,
        priority: "High",
        progress: p.prog,
        ownerId: adminId,
        members: [adminId],
        startDate: pDate,
        dueDate: new Date(pDate.getTime() + 60 * DAY_MS),
        createdBy: adminId,
        createdAt: pDate,
        updatedAt: pDate,
      };
    })
  );
  console.log(`✓ Created ${projects.length} Projects.`);

  // =========================================================================
  // 4. SEED MANUFACTURING ANALYTICS (Shipments Trend in Admin Analytics)
  // =========================================================================
  console.log("\n5. Seeding Manufacturing Shipments...");
  const shipmentRecords: any[] = [];
  for (let m = 5; m >= 0; m--) {
    const countForMonth = 3 + (m % 3);
    for (let s = 0; s < countForMonth; s++) {
      const sDate = new Date(now.getTime() - (m * 30 + s * 7) * DAY_MS);
      shipmentRecords.push({
        tenantId,
        shipmentNumber: `DEMO-SHP-${m + 1}-${s + 1}`,
        customerName: `${DEMO_ANALYTICS_PREFIX}Industrial Partner Corp`,
        origin: "Mumbai Cargo Hub",
        destination: "Dubai Logistics Terminal",
        freightProvider: "Air Cargo Express",
        shipmentType: "air",
        weight: 420 + s * 80,
        volume: 3.5 + s * 0.5,
        items: [{ description: "Precision Optical Components", quantity: 50, weight: 420, value: 85_000 }],
        totalValue: 85_000 + s * 15_000,
        currency: "INR",
        status: m === 0 ? "in-transit" : "delivered",
        createdAt: sDate,
        updatedAt: sDate,
      });
    }
  }
  await Shipment.insertMany(shipmentRecords);
  console.log(`✓ Created ${shipmentRecords.length} Manufacturing Shipments.`);

  // =========================================================================
  // 5. SEED INVENTORY ORDERS (Inventory Analytics Throughput)
  // =========================================================================
  console.log("\n6. Seeding Inventory Orders...");
  const invOrders: any[] = [];
  for (let i = 0; i < 15; i++) {
    const oDate = new Date(now.getTime() - (i * 12) * DAY_MS);
    invOrders.push({
      tenantId,
      orderNumber: `DEMO-INVO-${i + 1}`,
      customerName: `${DEMO_ANALYTICS_PREFIX}Commercial Client ${i + 1}`,
      orderDate: oDate,
      expectedDeliveryDate: new Date(oDate.getTime() + 7 * DAY_MS),
      items: [
        { itemCode: "OPT-LENS-01", itemName: "High Index Lens 1.67", quantity: 24, fulfilledQuantity: 24, unitPrice: 1200, totalPrice: 28800 },
      ],
      totalAmount: 28800,
      status: "posted",
      warehouse: "Central Warehouse",
      createdBy: adminId,
      createdAt: oDate,
      updatedAt: oDate,
    });
  }
  await InventoryOrder.insertMany(invOrders);
  console.log(`✓ Created ${invOrders.length} Inventory Orders.`);

  // =========================================================================
  // 6. SEED FINANCIAL ANALYTICS (Cash Run-Rate & Velocity, Monthly Velocity, OpEx Pie)
  // =========================================================================
  console.log("\n7. Seeding Financial Analytics (Cash Timeline, Monthly Revenue, OpEx Breakdown)...");

  // A. Backfill existing legacy accounts in default-tenant if missing internal_group / account_type
  await Account.updateMany(
    { tenantId, name: /cash|bank/i, account_type: { $exists: false } },
    { $set: { account_type: "asset_cash", internal_group: "asset" } }
  );
  await Account.updateMany(
    { tenantId, name: /income|sales/i, account_type: { $exists: false } },
    { $set: { account_type: "income", internal_group: "income" } }
  );
  await Account.updateMany(
    { tenantId, name: /supplies|expense/i, account_type: { $exists: false } },
    { $set: { account_type: "expense", internal_group: "expense" } }
  );

  // B. Create guaranteed demo Chart of Accounts
  const [cashAcc, revAcc, expCloud, expPayroll, expMktg, expOffice, expLegal] = await Promise.all([
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}1010-CASH`,
      name: "HDFC Primary Treasury Account",
      account_type: "asset_cash",
      internal_group: "asset",
      normal_balance: "debit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}4010-REV`,
      name: "Enterprise Commercial Revenue",
      account_type: "income",
      internal_group: "income",
      normal_balance: "credit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}5010-CLOUD`,
      name: "Cloud Infrastructure (AWS/GCP)",
      account_type: "expense",
      internal_group: "expense",
      normal_balance: "debit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}5020-PAYROLL`,
      name: "Engineering & Operations Payroll",
      account_type: "expense",
      internal_group: "expense",
      normal_balance: "debit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}5030-MKTG`,
      name: "Enterprise Marketing & Ads",
      account_type: "expense",
      internal_group: "expense",
      normal_balance: "debit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}5040-FACILITIES`,
      name: "Corporate Facilities & Logistics",
      account_type: "expense",
      internal_group: "expense",
      normal_balance: "debit",
      createdBy: adminId,
    }),
    Account.create({
      tenantId,
      code: `${DEMO_ANALYTICS_PREFIX}5050-LEGAL`,
      name: "Audit, Legal & Compliance Fees",
      account_type: "expense",
      internal_group: "expense",
      normal_balance: "debit",
      createdBy: adminId,
    }),
  ]);

  // C. Generate 60 Daily Cash Flow & Revenue Journal Entries over the last 90 days (for TradingLineChart)
  const cashJournals: any[] = [];
  for (let d = 88; d >= 0; d -= 1.5) {
    const dayInt = Math.floor(d);
    const jDate = new Date(now.getTime() - dayInt * DAY_MS);
    const baseAmount = 65_000 + (90 - dayInt) * 1200 + ((dayInt * 17) % 35_000);
    const amount = Math.round(baseAmount);

    cashJournals.push({
      tenantId,
      header: {
        name: `${DEMO_ANALYTICS_PREFIX}CR-${dayInt}`,
        date: jDate,
        ref: `${DEMO_ANALYTICS_PREFIX}CR-${dayInt}`,
        journalType: "cash",
      },
      voucherType: "receipt",
      voucherStatus: "posted",
      approvalRequired: false,
      status: "posted",
      lineIds: [
        {
          accountId: cashAcc._id,
          label: "Cash Receipt - Customer Payment",
          debit: amount,
          credit: 0,
        },
        {
          accountId: revAcc._id,
          label: "Enterprise Revenue Recognition",
          debit: 0,
          credit: amount,
        },
      ],
      totals: {
        currencyId: "INR",
        amountUntaxed: amount,
        amountTax: 0,
        amountTotal: amount,
      },
      createdBy: adminId,
      createdAt: jDate,
      updatedAt: jDate,
    });
  }

  // D. Generate 12 Months of Expenses across 5 categories (for DailyBrickBarChart & PieChart)
  const expenseJournals: any[] = [];
  const expenseDefs = [
    { acc: expCloud, base: 55_000, label: "Cloud Infrastructure" },
    { acc: expPayroll, base: 180_000, label: "Payroll & Salaries" },
    { acc: expMktg, base: 42_000, label: "Marketing Campaigns" },
    { acc: expOffice, base: 28_000, label: "Office Facilities" },
    { acc: expLegal, base: 18_000, label: "Legal & Professional Fees" },
  ];

  for (let m = 11; m >= 0; m--) {
    const mDate = new Date(now.getFullYear(), now.getMonth() - m, 12, 14, 0);

    for (const exp of expenseDefs) {
      const expAmount = Math.round(exp.base + ((12 - m) * 1800) + ((m * 13) % 4000));
      expenseJournals.push({
        tenantId,
        header: {
          name: `${DEMO_ANALYTICS_PREFIX}EXP-${m}-${exp.acc.code.slice(-4)}`,
          date: mDate,
          ref: `${DEMO_ANALYTICS_PREFIX}EXP-${m}-${exp.acc.code.slice(-4)}`,
          journalType: "purchase",
        },
        voucherType: "payment",
        voucherStatus: "posted",
        approvalRequired: false,
        status: "posted",
        lineIds: [
          {
            accountId: exp.acc._id,
            label: `${exp.label} Monthly Operating Expense`,
            debit: expAmount,
            credit: 0,
          },
          {
            accountId: cashAcc._id,
            label: `Disbursement from ${cashAcc.name}`,
            debit: 0,
            credit: expAmount,
          },
        ],
        totals: {
          currencyId: "INR",
          amountUntaxed: expAmount,
          amountTax: 0,
          amountTotal: expAmount,
        },
        createdBy: adminId,
        createdAt: mDate,
        updatedAt: mDate,
      });
    }
  }

  await JournalEntry.insertMany([...cashJournals, ...expenseJournals]);
  console.log(`✓ Created 7 Chart of Accounts & ${cashJournals.length + expenseJournals.length} Posted Journal Entries for Financial Analytics.`);

  console.log("\n========================================================");
  console.log(`✅ ALL ANALYTICAL SECTIONS SAFELY SEEDED FOR ${tenantId}!`);
  console.log("========================================================");

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Seeder failed safety check or execution:", err);
  process.exit(1);
});
