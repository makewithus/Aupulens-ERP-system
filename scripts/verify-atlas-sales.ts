import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS SALES & QUOTATIONS READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  const salesCollections = [
    "salesquotations",
    "saleorders",
    "documentprefixes",
    "counters",
    "customers",
    "salesinvoices",
  ];

  for (const c of salesCollections) {
    if (collections.includes(c)) {
      const count = await db.collection(c).countDocuments();
      const defaultCount = await db.collection(c).countDocuments({ tenantId: "default-tenant" });
      const qaCount = await db.collection(c).countDocuments({ tenantId: "qa-aupulens-ai" });
      console.log(`Collection "${c}": ${count} docs (default-tenant: ${defaultCount}, qa-aupulens-ai: ${qaCount})`);

      const indexes = await db.collection(c).indexes();
      console.log(`  Indexes on ${c}:`, indexes.map(i => `${i.name}: ${JSON.stringify(i.key)} (unique: ${!!i.unique})`));
    } else {
      console.log(`Collection "${c}": NOT PRESENT`);
    }
  }

  // Sample quotations inspection
  if (collections.includes("salesquotations")) {
    const quotes = await db.collection("salesquotations").find({}).limit(5).toArray();
    console.log(`\nSample Quotations (${quotes.length} inspected):`);
    for (const q of quotes) {
      console.log(`  Quote ${q.quoteNumber || q._id}: status=${q.status}, tenantId=${q.tenantId}, total=${q.totalAmount}, lines=${q.lineItems?.length || 0}`);
    }
  }

  // Sample sales orders inspection
  if (collections.includes("saleorders")) {
    const orders = await db.collection("saleorders").find({}).limit(5).toArray();
    console.log(`\nSample Sale Orders (${orders.length} inspected):`);
    for (const o of orders) {
      const name = o.header?.name || o.orderNumber || o._id;
      console.log(`  Order ${name}: status=${o.status || o.salesOrderStatus}, tenantId=${o.tenantId}, total=${o.totals?.amountTotal || o.totalAmount}, lines=${o.orderLines?.length || 0}`);
    }
  }

  // Check document prefixes
  if (collections.includes("documentprefixes")) {
    const prefixes = await db.collection("documentprefixes").find({}).toArray();
    console.log(`\nDocument Prefixes (${prefixes.length} total):`);
    for (const p of prefixes) {
      console.log(`  DocType: ${p.documentType}, Kind: ${p.kind}, Value: ${p.value}, Default: ${p.isDefault}, Tenant: ${p.tenantId}`);
    }
  }

  // Orphan checks: quotes pointing to missing customers
  if (collections.includes("salesquotations") && collections.includes("customers")) {
    const quotes = await db.collection("salesquotations").find({}).toArray();
    let orphanQuotes = 0;
    for (const q of quotes) {
      if (q.customerId) {
        const custExists = await db.collection("customers").countDocuments({ _id: q.customerId });
        if (!custExists) {
          orphanQuotes++;
          console.warn(`  ORPHAN QUOTE: ${q.quoteNumber} references missing customerId ${q.customerId}`);
        }
      }
    }
    console.log(`\nOrphan Quotes check: ${orphanQuotes} orphans found out of ${quotes.length} quotes.`);
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});

