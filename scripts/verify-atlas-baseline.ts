import "dotenv/config";
import mongoose from "mongoose";

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI not found");
    process.exit(1);
  }

  // Parse URI safely without exposing user/pass
  const uriObj = new URL(uri.replace("mongodb+srv://", "https://").replace("mongodb://", "http://"));
  const host = uriObj.host;
  const dbName = uriObj.pathname.replace(/^\//, "").split("?")[0];

  console.log("=== ATLAS ENVIRONMENT CONFIRMATION ===");
  console.log(`Host Suffix: ...${host.slice(-25)}`);
  console.log(`Database Name: ${dbName}`);
  console.log(`ALLOW_LIVE_PAYMENTS: ${process.env.ALLOW_LIVE_PAYMENTS}`);
  console.log(`ADMIN_TENANT: ${process.env.ADMIN_TENANT}`);

  await mongoose.connect(uri);
  const db = mongoose.connection.db!;

  const collections = (await db.listCollections().toArray()).map((c) => c.name).sort();
  console.log(`Total Collections in DB: ${collections.length}`);

  const coreTables = [
    "organizations",
    "users",
    "customers",
    "invoices",
    "salesinvoices",
    "payments",
    "journalentries",
    "accounts",
    "purchaseorders",
    "vendorbills",
    "stocks",
  ];

  console.log("\nCore Collection Document Counts (READ-ONLY BASELINE):");
  for (const table of coreTables) {
    if (collections.includes(table)) {
      const count = await db.collection(table).countDocuments();
      const defaultTenantCount = await db.collection(table).countDocuments({ tenantId: "default-tenant" });
      console.log(`  - ${table}: ${count} total (${defaultTenantCount} in default-tenant)`);
    } else {
      console.log(`  - ${table}: (collection not present)`);
    }
  }

  await mongoose.disconnect();
  console.log("\n=== BASELINE READ-ONLY CHECK COMPLETE ===");
}

main().catch((err) => {
  console.error("Connection failed:", err.message);
  process.exit(1);
});

