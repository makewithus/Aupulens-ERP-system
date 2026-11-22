/**
 * Cleanup script to remove all demo records created by scripts/seed-analytics-demo.ts
 *
 * SAFETY GUARANTEES:
 * 1. Requires explicit `--confirm-db=<database>` matching MONGODB_URI.
 * 2. Requires explicit `--tenant=<tenantId>` — never runs broadly.
 * 3. Strictly targets records prefixed with "DEMO-ANALYTICS-" or "DEMO-".
 * 4. Never deletes, touches, or modifies any user, production, or customer record.
 *
 * Run:
 *   npx tsx scripts/cleanup-analytics-demo.ts --confirm-db=Aupulens-erp --tenant=default-tenant
 */
import dns from "dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";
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
  console.log(`Connecting to database to clean up demo data for tenant: ${tenantId}...`);
  await connectDB();

  const [opps, leads, accounts, att, emps, depts, projs, shps, orders, finJournals, finAccounts] = await Promise.all([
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

  console.log("\nCleanup Summary:");
  console.log(`- Opportunities removed: ${opps.deletedCount}`);
  console.log(`- Leads removed:         ${leads.deletedCount}`);
  console.log(`- Accounts removed:      ${accounts.deletedCount}`);
  console.log(`- Attendance removed:    ${att.deletedCount}`);
  console.log(`- Employees removed:     ${emps.deletedCount}`);
  console.log(`- Departments removed:   ${depts.deletedCount}`);
  console.log(`- Projects removed:      ${projs.deletedCount}`);
  console.log(`- Shipments removed:     ${shps.deletedCount}`);
  console.log(`- Orders removed:        ${orders.deletedCount}`);
  console.log(`- Finance Journals rem:  ${finJournals.deletedCount}`);
  console.log(`- Finance Accounts rem:  ${finAccounts.deletedCount}`);

  console.log("\nCleanup successfully completed.");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Cleanup failed safety check or execution:", err);
  process.exit(1);
});
