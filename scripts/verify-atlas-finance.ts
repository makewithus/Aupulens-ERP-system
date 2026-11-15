import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS ACCOUNTING & FINANCE READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  const financeCols = [
    "accounts",
    "accounttypes",
    "journalentries",
    "transactionlocks",
    "bankaccounts",
    "fiscalyears",
  ];

  for (const c of financeCols) {
    if (collections.includes(c)) {
      const total = await db.collection(c).countDocuments();
      const defCount = await db.collection(c).countDocuments({ tenantId: "default-tenant" });
      const qaCount = await db.collection(c).countDocuments({ tenantId: "qa-aupulens-ai" });
      console.log(`Collection "${c}": ${total} docs (default-tenant: ${defCount}, qa-aupulens-ai: ${qaCount})`);

      const indexes = await db.collection(c).indexes();
      console.log(`  Indexes on ${c}:`, indexes.map(i => `${i.name}: ${JSON.stringify(i.key)} (unique: ${!!i.unique})`));
    } else {
      console.log(`Collection "${c}": NOT PRESENT`);
    }
  }

  // Inspect journal entries and verify debit == credit
  if (collections.includes("journalentries")) {
    const allJournals = await db.collection("journalentries").find({}).toArray();
    console.log(`\nInspecting ${allJournals.length} Journal Entries on Atlas DB:`);
    let balancedCount = 0;
    let unbalancedCount = 0;

    for (const j of allJournals) {
      let totalDr = 0;
      let totalCr = 0;
      for (const line of (j.lineIds || [])) {
        totalDr += Number(line.debit) || 0;
        totalCr += Number(line.credit) || 0;
      }
      const isBalanced = Math.abs(totalDr - totalCr) < 0.01;
      if (isBalanced) balancedCount++;
      else {
        unbalancedCount++;
        console.warn(`  UNBALANCED JOURNAL: ${j.header?.name || j._id} - Dr: ${totalDr}, Cr: ${totalCr}`);
      }
      console.log(`  Journal ${j.header?.name || j._id}: tenant=${j.tenantId}, status=${j.status || j.voucherStatus}, Dr=${totalDr}, Cr=${totalCr}, balanced=${isBalanced}, lines=${j.lineIds?.length || 0}`);
    }
    console.log(`\nJournal Balance Summary: ${balancedCount} balanced, ${unbalancedCount} unbalanced out of ${allJournals.length}`);
  }

  // Inspect accounts
  if (collections.includes("accounts")) {
    const sampleAccounts = await db.collection("accounts").find({}).limit(5).toArray();
    console.log(`\nSample Accounts (5 inspected):`);
    for (const a of sampleAccounts) {
      console.log(`  Account ${a.code} - ${a.name}: tenant=${a.tenantId}, group=${a.internal_group || a.internalGroup}, type=${a.account_type || a.accountType}`);
    }
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});

