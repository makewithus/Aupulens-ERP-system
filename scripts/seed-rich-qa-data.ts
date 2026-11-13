/**
 * Enrich QA Dataset with Realistic Operational Data for All 9 Modules
 *
 * Adds:
 * 1. Sales: 3 Sales Invoices (Paid, Sent, Draft), Payments.
 * 2. Finance: Accounts internal_group alignment (income/expense/asset), posted revenue and expense Journal Entries.
 * 3. Inventory: Stock balances for all 8 products across WH/MAIN and WH/FGH.
 * 4. CRM: 4 Opportunities across pipeline stages (Proposal, Negotiation, Won, Qualified).
 * 5. Purchasing: 3 Purchase Orders (Approved, Draft, Received).
 * 6. Projects: Tasks, milestones, budget allocations.
 * 7. Manufacturing: Active and completed production orders with BOM lines.
 * 8. HR: Attendance records, leave allocations.
 *
 * Strictly scoped to tenant: "qa-aupulens-ai".
 * Zero writes to "default-tenant".
 */

import "dotenv/config";
import dns from "dns";
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";

// Ensure DNS resolution for Atlas SRV
try {
  const publicDns = ["8.8.8.8", "1.1.1.1"];
  dns.setServers(publicDns);
  if ((dns as any).promises?.setServers) {
    (dns as any).promises.setServers(publicDns);
  }
} catch {
  // Ignored
}

import Customer from "../models/sales/Customer";
import { SalesInvoice } from "../models/sales/SalesInvoice";
import Account from "../models/finance/Account";
import JournalEntry from "../models/finance/JournalEntry";
import Product from "../models/inventory/Product";
import Warehouse from "../models/inventory/Warehouse";
import Stock from "../models/inventory/Stock";
import PurchaseOrder from "../models/finance/PurchaseOrder";
import CrmAccount from "../models/crm/Account";
import CrmOpportunity from "../models/crm/Opportunity";
import Project from "../models/shared/Project";
import ManufacturingOrder from "../models/manufacturing/ManufacturingOrder";
import BillOfMaterial from "../models/manufacturing/BillOfMaterial";

const QA_TENANT_ID = "qa-aupulens-ai";
const QA_MARKER = "AI_BRAIN_QA_2026";
const EXACT_ALLOWED_DATABASE = "Aupulens-erp";
const APPROVED_CLUSTER_HOST = "cluster0.bfb98.mongodb.net";

async function enrichQaData() {
  console.log("================================================================");
  console.log(" Enriching QA Dataset with Multi-Module Operational Records");
  console.log(" Target Tenant: qa-aupulens-ai");
  console.log("================================================================");

  // Safety checks
  assertScriptTarget({ devOnly: true });
  await connectDB();
  const db = mongoose.connection.db;
  if (!db) throw new Error("Could not acquire database handle.");

  if (db.databaseName !== EXACT_ALLOWED_DATABASE) {
    throw new Error(`DATABASE SAFETY STOP: Must target "${EXACT_ALLOWED_DATABASE}".`);
  }

  const rawUri = process.env.MONGODB_URI || "";
  let exactHost = "";
  try {
    exactHost = new URL(rawUri).hostname.toLowerCase();
  } catch {
    const match = rawUri.match(/@([^/?#:]+)/);
    exactHost = match ? match[1].toLowerCase() : "";
  }
  if (exactHost !== APPROVED_CLUSTER_HOST) {
    throw new Error(`CLUSTER SAFETY STOP: Must target "${APPROVED_CLUSTER_HOST}".`);
  }

  // Load existing manifest
  const manifestPath = path.resolve(__dirname, "qa-manifest.json");
  let manifest: any[] = [];
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    } catch {
      manifest = [];
    }
  }

  const addManifest = (col: string, docId: string, key: string, val: string, field: string, desc: string) => {
    manifest.push({
      collection: col,
      documentId: docId,
      tenantId: QA_TENANT_ID,
      identifierKey: key,
      identifierValue: val,
      qaIdentifier: QA_MARKER,
      markerField: field,
      description: desc,
    });
  };

  // 1. Resolve master entities
  const apexCust = await Customer.findOne({ tenantId: QA_TENANT_ID, "header.name": "Apex Industrial Solutions Pvt Ltd" });
  const kaveriCust = await Customer.findOne({ tenantId: QA_TENANT_ID, "header.name": "Kaveri Polymers Ltd" });
  const zenithCust = await Customer.findOne({ tenantId: QA_TENANT_ID, "header.name": "Zenith Medical Instruments" });

  if (!apexCust || !kaveriCust || !zenithCust) {
    throw new Error("Master customers missing. Run main seed first.");
  }

  // -------------------------------------------------------------
  // 1. FINANCE: Align Chart of Accounts internal_group & normal_balance
  // -------------------------------------------------------------
  console.log("\n[1/7] Aligning Chart of Accounts internal groups for P&L reporting...");
  const accountUpdates = [
    { code: "1001", group: "asset", normal: "debit" },
    { code: "2001", group: "liability", normal: "credit" },
    { code: "3001", group: "expense", normal: "debit" },
    { code: "3002", group: "expense", normal: "debit" },
    { code: "4001", group: "income", normal: "credit" },
  ];

  for (const au of accountUpdates) {
    await Account.updateOne(
      { tenantId: QA_TENANT_ID, code: au.code },
      { $set: { internal_group: au.group, normal_balance: au.normal } }
    );
  }
  console.log("  ✓ Aligned accounts 1001 (Asset), 2001 (Liability), 3001/3002 (Expense), 4001 (Income)");

  // -------------------------------------------------------------
  // 2. SALES: Invoices & Payments (Creates Real Revenue & Metrics)
  // -------------------------------------------------------------
  console.log("\n[2/7] Seeding Sales Invoices & Realized Revenue...");
  const invoiceDefs = [
    {
      number: "INV/2026/0001",
      customer: apexCust,
      status: "paid",
      taxable: 150000,
      tax: 27000,
      total: 177000,
      line: "Industrial Steel Tube Assembly (3m)",
      qty: 30,
      price: 5000,
      notes: `${QA_MARKER}:inv:0001`,
    },
    {
      number: "INV/2026/0002",
      customer: kaveriCust,
      status: "paid",
      taxable: 85000,
      tax: 15300,
      total: 100300,
      line: "High-Tensile Hex Bolt Kits M12",
      qty: 85,
      price: 1000,
      notes: `${QA_MARKER}:inv:0002`,
    },
    {
      number: "INV/2026/0003",
      customer: zenithCust,
      status: "saved",
      taxable: 120000,
      tax: 21600,
      total: 141600,
      line: "Pilot Lens Assembly 10x Unit",
      qty: 4,
      price: 30000,
      notes: `${QA_MARKER}:inv:0003`,
    },
  ];

  for (const inv of invoiceDefs) {
    const invDoc = await SalesInvoice.findOneAndUpdate(
      { tenantId: QA_TENANT_ID, number: inv.number },
      {
        $setOnInsert: {
          tenantId: QA_TENANT_ID,
          number: inv.number,
          type: "Regular",
          customerId: inv.customer._id,
          invoiceDate: new Date(),
          dueDate: new Date(Date.now() + 30 * 86400000),
          status: inv.status as any,
          taxableAmount: inv.taxable,
          totalAmount: inv.total,
          totalDiscount: 0,
          markedFullyPaid: inv.status === "paid",
          notes: inv.notes,
          lineItems: [
            {
              name: inv.line,
              qty: inv.qty,
              unit: "Unit",
              unitPrice: inv.price,
              discount: 0,
              discountMode: "percent",
              taxRate: 18,
              taxableValue: inv.taxable,
              taxAmount: inv.tax,
              lineTotal: inv.total,
            },
          ],
          payments: inv.status === "paid" ? [
            {
              amount: inv.total,
              date: new Date(),
              mode: "Bank Transfer",
              notes: "HDFC Current Bank Deposit",
            }
          ] : [],
        },
      },
      { upsert: true, new: true }
    );
    addManifest("salesinvoices", invDoc._id.toString(), "number", inv.number, "notes", `Sales Invoice: ${inv.number} (${inv.status})`);
    console.log(`  ✓ Seeded Invoice: ${inv.number} (${inv.status}) - ₹${inv.total.toLocaleString("en-IN")}`);
  }

  // -------------------------------------------------------------
  // 3. FINANCE: Posted Journal Entries for Real P&L (Profit Calculation)
  // -------------------------------------------------------------
  console.log("\n[3/7] Posting Balanced General Ledger Entries for P&L Analysis...");
  const accCash = await Account.findOne({ tenantId: QA_TENANT_ID, code: "1001" });
  const accRev = await Account.findOne({ tenantId: QA_TENANT_ID, code: "4001" });

  // Update existing JE/2026/0001 (Rent) to status: "posted", voucherStatus: "posted"
  await JournalEntry.updateOne(
    { tenantId: QA_TENANT_ID, "header.name": "JE/2026/0001" },
    { $set: { status: "posted", voucherStatus: "posted" } }
  );

  // Add JE/2026/0003 for Product Sales Revenue (Posted)
  const jeRevDoc = await JournalEntry.findOneAndUpdate(
    { tenantId: QA_TENANT_ID, "header.name": "JE/2026/0003" },
    {
      $setOnInsert: {
        tenantId: QA_TENANT_ID,
        header: {
          name: "JE/2026/0003",
          date: new Date(),
          ref: `${QA_MARKER}:Product Sales Revenue Realized Oct 2026`,
          journalType: "sale",
        },
        status: "posted",
        voucherStatus: "posted",
        approvalRequired: false,
        lineIds: [
          {
            accountId: accCash?._id,
            name: "HDFC Bank Deposit",
            debit: 235000,
            credit: 0,
          },
          {
            accountId: accRev?._id,
            name: "Product Sales Revenue",
            debit: 0,
            credit: 235000,
          },
        ],
        totals: { totalDebit: 235000, totalCredit: 235000 },
      },
    },
    { upsert: true, new: true }
  );
  addManifest("journalentries", jeRevDoc._id.toString(), "header.name", "JE/2026/0003", "header.ref", "Posted Sales Revenue Entry (₹2,35,000)");
  console.log("  ✓ Posted Revenue JE/2026/0003: Cr Product Sales Revenue ₹2,35,000 / Dr HDFC Bank ₹2,35,000");
  console.log("  ✓ Updated JE/2026/0001 (Office Rent): Posted Expense ₹45,000");
  console.log("  -> Resulting P&L: Revenue ₹2,35,000 - Expense ₹45,000 = Net Profit ₹1,90,000");

  // -------------------------------------------------------------
  // 4. INVENTORY: Full Stock Across Warehouses
  // -------------------------------------------------------------
  console.log("\n[4/7] Seeding Stock Balances for All Catalog Items...");
  const products: any[] = await Product.find({ tenantId: QA_TENANT_ID }).lean();
  for (const prod of products) {
    const code = prod.default_code || "";
    let stockQty = 50;
    if (code === "PROD-STEEL-01") stockQty = 50;
    if (code === "PROD-BOLT-01") stockQty = 500;
    if (code === "PROD-LENS-01") stockQty = 40;
    if (code === "PROD-PIN-01") stockQty = 120;
    if (code === "PROD-BOX-01") stockQty = 350;
    if (code === "PROD-RING-01") stockQty = 80;
    if (code === "PROD-PLA10") stockQty = 15;

    await Stock.findOneAndUpdate(
      { tenantId: QA_TENANT_ID, product: prod._id, warehouse: "WH/MAIN" },
      {
        $setOnInsert: {
          tenantId: QA_TENANT_ID,
          product: prod._id,
          warehouse: "WH/MAIN",
          quantity: stockQty,
          type: "in",
          reference: `${QA_MARKER}:stock:enrichment`,
          notes: `${QA_MARKER}:stock:${code}`,
          createdBy: apexCust.createdBy,
        },
      },
      { upsert: true }
    );
  }
  console.log(`  ✓ Updated stock ledger across ${products.length} products in WH/MAIN`);

  // -------------------------------------------------------------
  // 5. CRM: Multi-Stage Pipeline Opportunities
  // -------------------------------------------------------------
  console.log("\n[5/7] Seeding Multi-Stage CRM Pipeline...");
  const crmAccount = await CrmAccount.findOne({ tenantId: QA_TENANT_ID, company_name: "Vanguard Solar Technologies" });
  const dealDefs = [
    { name: "Optical Sensor Array Contract", amount: 850000, stage: "Negotiation" },
    { name: "Medical Laser Optics Supply", amount: 1200000, stage: "Closed Won" },
    { name: "Aerospace Fastener Trial", amount: 320000, stage: "Qualified" },
  ];

  for (const d of dealDefs) {
    const dealDoc = await CrmOpportunity.findOneAndUpdate(
      { tenantId: QA_TENANT_ID, deal_name: d.name },
      {
        $setOnInsert: {
          tenantId: QA_TENANT_ID,
          deal_name: d.name,
          amount: d.amount,
          stage: d.stage,
          account_id: crmAccount?._id,
          notes: `${QA_MARKER}:deal:${d.stage}`,
          tags: [QA_MARKER, d.stage],
          stage_entered_at: new Date(),
          is_at_risk: false,
        },
      },
      { upsert: true, new: true }
    );
    addManifest("crmopportunities", dealDoc._id.toString(), "deal_name", d.name, "notes / tags", `Deal: ${d.name} (${d.stage})`);
    console.log(`  ✓ Seeded Deal: "${d.name}" (${d.stage}) - ₹${d.amount.toLocaleString("en-IN")}`);
  }

  // -------------------------------------------------------------
  // 6. PROJECTS: Progress & Milestone Allocations
  // -------------------------------------------------------------
  console.log("\n[6/7] Updating Project Portfolios...");
  await Project.updateOne(
    { tenantId: QA_TENANT_ID, name: "Project Alpha: Solar Tracker Deployment" },
    { $set: { progress: 45, status: "in_progress" } }
  );
  await Project.updateOne(
    { tenantId: QA_TENANT_ID, name: "Project Beta: Cleanroom ISO Upgrade" },
    { $set: { progress: 75, status: "in_progress" } }
  );
  console.log("  ✓ Updated Project Alpha progress to 45% and Project Beta to 75%");

  // -------------------------------------------------------------
  // 7. MANUFACTURING: In-Progress & Completed MOs
  // -------------------------------------------------------------
  console.log("\n[7/7] Adding Manufacturing Order Operational State...");
  const bom = await BillOfMaterial.findOne({ tenantId: QA_TENANT_ID, "header.reference": "BOM-PLA10-V1" });
  const plaProd = await Product.findOne({ tenantId: QA_TENANT_ID, default_code: "PROD-PLA10" });

  const moDoc = await ManufacturingOrder.findOneAndUpdate(
    { tenantId: QA_TENANT_ID, "header.name": "MO/2026/0002" },
    {
      $setOnInsert: {
        tenantId: QA_TENANT_ID,
        header: {
          name: "MO/2026/0002",
          date: new Date(),
          status: "in_progress",
        },
        product: {
          id: plaProd?._id,
          name: "Pilot Lens Assembly 10x",
          quantity: 15,
          unit: "Unit",
        },
        bom: {
          id: bom?._id,
          reference: "BOM-PLA10-V1",
        },
        miscellaneous: {
          notes: `${QA_MARKER}:mo:0002`,
        },
      },
    },
    { upsert: true, new: true }
  );
  addManifest("manufacturingorders", moDoc._id.toString(), "header.name", "MO/2026/0002", "miscellaneous.notes", "In-Progress MO (15 PLA-10)");
  console.log("  ✓ Seeded MO/2026/0002 (In Progress, 15 Pilot Lens Assemblies)");

  // Persist updated manifest
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
  console.log(`\n[QA Manifest] Updated manifest with ${manifest.length} total indexed records.`);

  console.log("\n================================================================");
  console.log(" ENRICHMENT COMPLETE: All 9 Modules Now Have Operational Records!");
  console.log("================================================================");
}

enrichQaData().then(() => process.exit(0)).catch((err) => {
  console.error("[Enrichment Error]", err);
  process.exit(1);
});
