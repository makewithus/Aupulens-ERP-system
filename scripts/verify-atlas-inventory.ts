import "dotenv/config";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  console.log("=== ATLAS INVENTORY & STOCK READ-ONLY INSPECTION ===");

  const collections = (await db.listCollections().toArray()).map((c) => c.name);

  const invCols = [
    "warehouses",
    "inventoryitems",
    "stocks",
    "stockmoves",
    "stocktransfers",
    "batches",
    "inventoryorders",
  ];

  for (const c of invCols) {
    if (collections.includes(c)) {
      const total = await db.collection(c).countDocuments();
      const defCount = await db.collection(c).countDocuments({ tenantId: "default-tenant" });
      const qaCount = await db.collection(c).countDocuments({ tenantId: "qa-aupulens-ai" });
      const otherCount = total - defCount - qaCount;
      console.log(`\nCollection "${c}": ${total} docs (default-tenant: ${defCount}, qa-aupulens-ai: ${qaCount}, other: ${otherCount})`);

      const indexes = await db.collection(c).indexes();
      console.log(`  Indexes on ${c}:`);
      indexes.forEach((idx) => {
        console.log(`    - ${idx.name}: ${JSON.stringify(idx.key)} (unique: ${!!idx.unique})`);
      });
    } else {
      console.log(`\nCollection "${c}": NOT PRESENT`);
    }
  }

  // 1. Inspect Warehouses
  if (collections.includes("warehouses")) {
    const whs = await db.collection("warehouses").find({}).toArray();
    console.log(`\nInspecting ${whs.length} Warehouses:`);
    for (const w of whs) {
      console.log(`  Warehouse: ${w.name} (${w.warehouseCode}) | Tenant: ${w.tenantId} | Status: ${w.status} | Cap: ${w.capacity}`);
    }
  }

  // 2. Inspect Stock ledger entries
  if (collections.includes("stocks")) {
    const stocks = await db.collection("stocks").find({}).toArray();
    console.log(`\nInspecting ${stocks.length} Stock Ledger Entries:`);
    for (const s of stocks) {
      console.log(`  Stock: Ref: ${s.reference} | Product: ${s.product} | Qty: ${s.quantity} | Type: ${s.type} | Reserved: ${s.isReserved} | Warehouse: ${s.warehouse || "N/A"} | Tenant: ${s.tenantId}`);
    }
  }

  // 3. Inspect Stock Transfers
  if (collections.includes("stocktransfers")) {
    const transfers = await db.collection("stocktransfers").find({}).toArray();
    console.log(`\nInspecting ${transfers.length} Stock Transfers:`);
    for (const t of transfers) {
      console.log(`  Transfer: ${t.header?.name} | OpType: ${t.header?.operationType} | Status: ${t.status} | Tenant: ${t.tenantId} | GRN: ${t.grnNumber || "N/A"} | Lines: ${t.operations_tab?.length || 0}`);
      if (t.operations_tab?.length) {
        t.operations_tab.forEach((op: any, i: number) => {
          console.log(`    Line ${i + 1}: Prod: ${op.productId} | Demand: ${op.demand} | Done: ${op.done}`);
        });
      }
    }
  }

  // 4. Inspect Stock Moves
  if (collections.includes("stockmoves")) {
    const moves = await db.collection("stockmoves").find({}).limit(10).toArray();
    const count = await db.collection("stockmoves").countDocuments({});
    console.log(`\nInspecting Stock Moves (sample 10 of ${count}):`);
    for (const m of moves) {
      console.log(`  Move: ${m.reference} | Type: ${m.moveType} | Status: ${m.moveStatus} | Valuation: ₹${m.valuation?.totalValue} | Journal: ${m.accounting?.journalEntryId || "NONE"} | Tenant: ${m.tenantId}`);
    }
  }

  console.log("\n=== INSPECTION COMPLETE ===");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Error inspecting Atlas inventory:", err);
  process.exit(1);
});
