import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS CRM READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  // Check customer count
  const customerCount = await db.collection("customers").countDocuments();
  const defaultTenantCustomers = await db.collection("customers").countDocuments({ tenantId: "default-tenant" });
  console.log(`Customers: ${customerCount} total (${defaultTenantCustomers} in default-tenant)`);

  const crmCollections = ["crmleads", "leads", "crmaccounts", "crmcontacts", "crmopportunities", "crmactivities", "crmauditlogs"];

  for (const c of crmCollections) {
    if (collections.includes(c)) {
      const count = await db.collection(c).countDocuments();
      const defaultCount = await db.collection(c).countDocuments({ tenantId: "default-tenant" });
      const qaCount = await db.collection(c).countDocuments({ tenantId: "qa-aupulens-ai" });
      console.log(`Collection "${c}": ${count} docs (default-tenant: ${defaultCount}, qa-aupulens-ai: ${qaCount})`);

      // Check indexes
      const indexes = await db.collection(c).indexes();
      console.log(`  Indexes on ${c}:`, indexes.map(i => `${i.name}: ${JSON.stringify(i.key)} (unique: ${!!i.unique})`));
    } else {
      console.log(`Collection "${c}": NOT PRESENT`);
    }
  }

  // Check for orphaned references between leads and accounts/contacts if any exist
  const leadsCol = collections.includes("crmleads") ? "crmleads" : collections.includes("leads") ? "leads" : null;
  if (leadsCol) {
    const leads = await db.collection(leadsCol).find({ status: "Converted" }).toArray();
    console.log(`Converted leads on DB: ${leads.length}`);
    for (const l of leads) {
      if (l.converted_account_id) {
        const accExists = await db.collection("crmaccounts").countDocuments({ _id: l.converted_account_id });
        if (!accExists) console.warn(`ORPHAN REFERENCE: Lead ${l._id} references non-existent account ${l.converted_account_id}`);
      }
    }
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});

