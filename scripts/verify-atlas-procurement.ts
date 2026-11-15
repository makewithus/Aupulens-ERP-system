import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS PROCUREMENT & VENDOR BILLS READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map((c) => c.name);

  // 1. Purchase Orders
  if (collections.includes("purchaseorders")) {
    const totalPOs = await db.collection("purchaseorders").countDocuments();
    const defCount = await db.collection("purchaseorders").countDocuments({ tenantId: "default-tenant" });
    const qaCount = await db.collection("purchaseorders").countDocuments({ tenantId: "qa-aupulens-ai" });
    const otherCount = totalPOs - defCount - qaCount;
    console.log(`\nCollection "purchaseorders": ${totalPOs} docs (default-tenant: ${defCount}, qa-aupulens-ai: ${qaCount}, other: ${otherCount})`);

    const indexes = await db.collection("purchaseorders").indexes();
    console.log("  Indexes on purchaseorders:");
    indexes.forEach((idx) => {
      console.log(`    - ${idx.name}: ${JSON.stringify(idx.key)} (unique: ${!!idx.unique})`);
    });

    const pos = await db.collection("purchaseorders").find({}).toArray();
    console.log(`\nInspecting ${pos.length} Purchase Orders:`);
    for (const po of pos) {
      console.log(`  PO: ${po.name} | Tenant: ${po.tenantId} | Status: ${po.status} | Total: ₹${po.totals?.amountTotal ?? "N/A"} | Lines: ${po.orderLines?.length ?? 0}`);
      if (po.orderLines?.length) {
        po.orderLines.forEach((l: any, i: number) => {
          console.log(`    Line ${i + 1}: ${l.name} | Qty: ${l.productQty} | Recv: ${l.receivedQty} | Billed: ${l.billedQty} | Rate: ₹${l.priceUnit}`);
        });
      }
    }
  } else {
    console.log('\nCollection "purchaseorders": NOT PRESENT');
  }

  // 2. Vendor Bills (invoices with moveType: "in_invoice")
  if (collections.includes("invoices")) {
    const totalBills = await db.collection("invoices").countDocuments({ moveType: "in_invoice" });
    const defBills = await db.collection("invoices").countDocuments({ tenantId: "default-tenant", moveType: "in_invoice" });
    const qaBills = await db.collection("invoices").countDocuments({ tenantId: "qa-aupulens-ai", moveType: "in_invoice" });
    console.log(`\nVendor Bills (invoices with moveType: "in_invoice"): ${totalBills} docs (default-tenant: ${defBills}, qa-aupulens-ai: ${qaBills})`);

    const bills = await db.collection("invoices").find({ moveType: "in_invoice" }).toArray();
    for (const b of bills) {
      console.log(`  Bill: ${b.name} | Tenant: ${b.tenantId} | State: ${b.state} | PayState: ${b.paymentState} | Total: ₹${b.amountTotal} | Residual: ₹${b.amountResidual} | PO Ref: "${b.poReference || "NONE"}" | Match: ${b.poMatchStatus}`);
      if (b.invoiceLines?.length) {
        b.invoiceLines.forEach((l: any, i: number) => {
          console.log(`    Line ${i + 1}: ${l.name} | Qty: ${l.quantity} | Rate: ₹${l.priceUnit} | Subtotal: ₹${l.priceSubtotal}`);
        });
      }
    }
  }

  // 3. Stock Moves & Transfers with incoming / procurement links
  if (collections.includes("stockmoves")) {
    const incomingMoves = await db.collection("stockmoves").countDocuments({ moveType: "incoming" });
    console.log(`\nStock Moves (incoming): ${incomingMoves} docs`);
  }
  if (collections.includes("stocktransfers")) {
    const incomingTransfers = await db.collection("stocktransfers").countDocuments({ "header.operationType": "incoming" });
    console.log(`Stock Transfers (incoming): ${incomingTransfers} docs`);
  }

  console.log("\n=== INSPECTION COMPLETE ===");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Error inspecting Atlas procurement:", err);
  process.exit(1);
});

