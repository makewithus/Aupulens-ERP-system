import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS PAYMENTS READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  if (collections.includes("payments")) {
    const totalPayments = await db.collection("payments").countDocuments();
    const defaultTenantPayments = await db.collection("payments").countDocuments({ tenantId: "default-tenant" });
    const qaPayments = await db.collection("payments").countDocuments({ tenantId: "qa-aupulens-ai" });
    console.log(`Total Payments: ${totalPayments} (default-tenant: ${defaultTenantPayments}, qa-aupulens-ai: ${qaPayments})`);

    // Status breakdown
    const statusCounts = await db.collection("payments").aggregate([
      { $group: { _id: { tenantId: "$tenantId", status: "$status" }, count: { $sum: 1 } } },
      { $sort: { "_id.tenantId": 1, count: -1 } }
    ]).toArray();
    console.log("\nPayment Status Breakdown:");
    for (const sc of statusCounts) {
      console.log(`  Tenant: ${sc._id.tenantId}, Status: ${sc._id.status || "(unset)"}, Count: ${sc.count}`);
    }

    // Indexes on payments
    const indexes = await db.collection("payments").indexes();
    console.log("\nIndexes on payments:");
    for (const i of indexes) {
      console.log(`  ${i.name}: ${JSON.stringify(i.key)} (unique: ${!!i.unique})`);
    }

    // Check duplicate payment numbers
    const dups = await db.collection("payments").aggregate([
      { $group: { _id: { tenantId: "$tenantId", paymentNumber: "$paymentNumber" }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } }
    ]).toArray();
    console.log(`\nDuplicate payment numbers: ${dups.length}`);

    // Inspect existing payments
    const allPayments = await db.collection("payments").find({}).toArray();
    console.log(`\nInspecting ${allPayments.length} Payments on DB:`);
    for (const p of allPayments) {
      console.log(`  Payment ${p.paymentNumber || p._id}: tenant=${p.tenantId}, amount=${p.amountReceived}, mode=${p.mode}, status=${p.status}, customerId=${p.customerId}, depositAcc=${p.depositToAccountId}, allocations=${p.allocations?.length || 0}`);
      for (const a of (p.allocations || [])) {
        console.log(`    Allocation -> invoiceId: ${a.invoiceId}, amount: ${a.amount}`);
      }
    }

    // Check invoice payments consistency
    if (collections.includes("salesinvoices")) {
      const invoicesWithPayments = await db.collection("salesinvoices").find({ "payments.0": { $exists: true } }).toArray();
      console.log(`\nInvoices with embedded payments: ${invoicesWithPayments.length}`);
      for (const inv of invoicesWithPayments) {
        const sumPayments = (inv.payments || []).reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0);
        console.log(`  Invoice ${inv.number} (${inv._id}): status=${inv.status}, total=${inv.totalAmount}, paymentsSum=${sumPayments}, paymentsCount=${inv.payments?.length || 0}`);
        for (const ip of inv.payments) {
          console.log(`    Subdoc Payment: id=${ip.paymentId || "(legacy)"}, amount=${ip.amount}, date=${ip.date}, mode=${ip.mode}`);
        }
      }
    }
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});

