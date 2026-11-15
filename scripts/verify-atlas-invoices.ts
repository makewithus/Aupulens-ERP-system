import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS CUSTOMER INVOICES READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  // Check salesinvoices collection
  if (collections.includes("salesinvoices")) {
    const totalInvoices = await db.collection("salesinvoices").countDocuments();
    const defaultTenantInvoices = await db.collection("salesinvoices").countDocuments({ tenantId: "default-tenant" });
    const qaInvoices = await db.collection("salesinvoices").countDocuments({ tenantId: "qa-aupulens-ai" });
    console.log(`Total Sales Invoices: ${totalInvoices} (default-tenant: ${defaultTenantInvoices}, qa-aupulens-ai: ${qaInvoices})`);

    // Status breakdown
    const statusCounts = await db.collection("salesinvoices").aggregate([
      { $group: { _id: { tenantId: "$tenantId", status: "$status" }, count: { $sum: 1 } } },
      { $sort: { "_id.tenantId": 1, count: -1 } }
    ]).toArray();
    console.log("\nInvoice Status Breakdown:");
    for (const sc of statusCounts) {
      console.log(`  Tenant: ${sc._id.tenantId}, Status: ${sc._id.status || "(unset)"}, Count: ${sc.count}`);
    }

    // Indexes on salesinvoices
    const indexes = await db.collection("salesinvoices").indexes();
    console.log("\nIndexes on salesinvoices:");
    for (const i of indexes) {
      console.log(`  ${i.name}: ${JSON.stringify(i.key)} (unique: ${!!i.unique})`);
    }

    // Check for duplicate invoice numbers per tenant
    const realDups = await db.collection("salesinvoices").aggregate([
      { $group: { _id: { tenantId: "$tenantId", number: "$number" }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } }
    ]).toArray();
    console.log(`\nDuplicate invoice numbers detected: ${realDups.length}`);
    for (const d of realDups) {
      console.warn(`  DUPLICATE: Tenant ${d._id.tenantId}, Number: ${d._id.number}, Count: ${d.count}`);
    }

    // Check customer references in salesinvoices
    const customersCol = collections.includes("customers") ? "customers" : null;
    if (customersCol) {
      const invoicesWithCust = await db.collection("salesinvoices").find({ customerId: { $exists: true, $ne: null } }).toArray();
      let orphanCust = 0;
      for (const inv of invoicesWithCust) {
        const custExists = await db.collection(customersCol).countDocuments({ _id: inv.customerId });
        if (!custExists) orphanCust++;
      }
      console.log(`\nCustomer Reference Integrity: ${orphanCust} invoices with non-existent customerId out of ${invoicesWithCust.length}`);
    }

    // Check journal entries linkage
    if (collections.includes("journalentries")) {
      const invoicesWithJournals = await db.collection("salesinvoices").find({ journalEntryIds: { $exists: true, $ne: [] } }).toArray();
      console.log(`\nInvoices with linked journal entries: ${invoicesWithJournals.length}`);
      let orphanJournals = 0;
      for (const inv of invoicesWithJournals) {
        for (const jid of (inv.journalEntryIds || [])) {
          const jExists = await db.collection("journalentries").countDocuments({ _id: jid });
          if (!jExists) orphanJournals++;
        }
      }
      console.log(`  Orphan Journal Entry references: ${orphanJournals}`);
    }

    // Sample inspected invoices
    const sampleInvoices = await db.collection("salesinvoices").find({}).limit(5).toArray();
    console.log("\nSample Invoices (5 inspected):");
    for (const inv of sampleInvoices) {
      console.log(`  Invoice ${inv.number}: tenant=${inv.tenantId}, status=${inv.status}, total=${inv.totalAmount}, taxable=${inv.taxableAmount}, lines=${inv.lineItems?.length || 0}, journals=${inv.journalEntryIds?.length || 0}`);
    }
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});
