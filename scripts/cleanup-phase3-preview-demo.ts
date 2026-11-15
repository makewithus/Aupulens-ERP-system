/**
 * Removes exactly the Phase 3 Preview demo data created by scripts/seed-phase3-preview-demo.ts. FOR THE OWNER TO RUN.
 *
 *   npx tsx scripts/cleanup-phase3-preview-demo.ts --confirm-db=<database name> --tenant=default-tenant
 *
 * Deletes only, in that tenant: journals named "DEMO-P3-..." with header.ref "DEMO-P3", sales orders named
 * "DEMO-P3-...", and the "DEMO-P3 Demo Customer" if nothing else refers to it. Prints counts; touches nothing else.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";
import JournalEntry from "../models/finance/JournalEntry";
import SaleOrder from "../models/sales/SaleOrder";
import Customer from "../models/sales/Customer";
import { DEMO_CUSTOMER, DEMO_PREFIX, DEMO_REF, tenantArg } from "./seed-phase3-preview-demo";

async function main() {
  assertScriptTarget({ devOnly: false });
  const tenantId = tenantArg();
  await connectDB();
  const name = { $regex: `^${DEMO_PREFIX}` };

  const journals = await JournalEntry.deleteMany({ tenantId, "header.name": name, "header.ref": DEMO_REF });
  const orders = await SaleOrder.deleteMany({ tenantId, "header.name": name });
  const customer = (await Customer.findOne({ tenantId, "header.name": DEMO_CUSTOMER }).select("_id").lean()) as any;
  let customers = 0;
  if (customer && !(await SaleOrder.exists({ tenantId, "header.partnerId": customer._id }))) {
    customers = (await Customer.deleteOne({ tenantId, _id: customer._id })).deletedCount;
  }
  console.log(`Removed ${journals.deletedCount} demo journals, ${orders.deletedCount} demo sales orders, ${customers} demo customer.`);
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.message : e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
