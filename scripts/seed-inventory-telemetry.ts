import dns from "dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import connectDB from "../lib/db";
import Warehouse from "../models/inventory/Warehouse";
import InventoryItem from "../models/inventory/InventoryItem";
import InventoryOrder from "../models/inventory/InventoryOrder";
import User from "../models/auth/User";

import Batch from "../models/inventory/Batch";

const STATUSES = ["pending", "processing", "shipped", "delivered", "fulfilled"];

const WAREHOUSE_CONFIGS = [
  { name: "Pune Regional Depot", code: "WH-PUN-01", capacity: 1000, utilization: 790 },
  { name: "Hyderabad Tech Depot", code: "WH-HYD-01", capacity: 1000, utilization: 650 },
  { name: "Delhi North Fulfillment Ctr", code: "WH-DEL-01", capacity: 1000, utilization: 790 },
  { name: "Bengaluru South Facility", code: "WH-BLR-01", capacity: 1000, utilization: 710 },
  { name: "Mumbai Central Logistics Hub", code: "WH-MUM-01", capacity: 1000, utilization: 760 },
];

const ITEMS_TEMPLATE = [
  { code: "OPT-LNS-001", name: "Single Vision 1.56 AR Lens", category: "Optical Components", unit: "Pairs", cost: 450, qty: 320, reorder: 80 },
  { code: "OPT-LNS-002", name: "High Index 1.67 Blue Block", category: "Optical Components", unit: "Pairs", cost: 1250, qty: 180, reorder: 50 },
  { code: "OPT-LNS-003", name: "Progressive Freeform 1.60", category: "Optical Components", unit: "Pairs", cost: 2400, qty: 95, reorder: 30 },
  { code: "RAW-PLY-001", name: "Polycarbonate Monomer Kegs", category: "Raw Materials", unit: "Kegs", cost: 4500, qty: 65, reorder: 20 },
  { code: "RAW-BLN-001", name: "CR-39 Semi-Finished Pucks", category: "Raw Materials", unit: "Pcs", cost: 320, qty: 540, reorder: 150 },
  { code: "FRM-TIT-001", name: "Titanium Ultralight Frames", category: "Finished Goods", unit: "Pcs", cost: 1800, qty: 140, reorder: 40 },
  { code: "FRM-ACT-001", name: "Acetate Classic Frame Line", category: "Finished Goods", unit: "Pcs", cost: 950, qty: 260, reorder: 60 },
  { code: "CHM-COA-001", name: "Hydrophobic Dip Solution", category: "Chemicals", unit: "Liters", cost: 3800, qty: 45, reorder: 15 },
  { code: "CHM-POL-001", name: "Optical Polishing Compound", category: "Chemicals", unit: "Kg", cost: 650, qty: 210, reorder: 50 },
  { code: "ACC-CLT-001", name: "Microfiber Cloth Ultra-Density", category: "Accessories", unit: "Pcs", cost: 35, qty: 1500, reorder: 400 },
  { code: "ACC-CSE-001", name: "Hard Protective Shell Case", category: "Accessories", unit: "Pcs", cost: 120, qty: 680, reorder: 200 },
];

async function seed() {
  const tenantId = process.argv.find((a) => a.startsWith("--tenant="))?.split("=")[1] || "default-tenant";
  console.log(`Connecting to DB for tenant ${tenantId}...`);
  assertScriptTarget({ devOnly: true });
  await connectDB();

  const admin = await User.findOne({ tenantId, role: "admin" }).select("_id").lean();
  const adminId = admin?._id || new mongoose.Types.ObjectId();

  // 1. Ensure warehouses exist and have proper utilization
  console.log("Upserting warehouses...");
  for (const wh of WAREHOUSE_CONFIGS) {
    await Warehouse.findOneAndUpdate(
      { tenantId, name: wh.name },
      {
        $set: {
          tenantId,
          name: wh.name,
          warehouseCode: wh.code,
          capacity: wh.capacity,
          currentUtilization: wh.utilization,
          status: "active",
          type: "standard",
          createdBy: adminId,
        },
      },
      { upsert: true, new: true }
    );
  }
  console.log("✓ Warehouses updated with realistic capacities & utilizations.");

  // 2. Seed Inventory Items across all warehouses
  console.log("Upserting inventory stock items...");
  for (let wIdx = 0; wIdx < WAREHOUSE_CONFIGS.length; wIdx++) {
    const wh = WAREHOUSE_CONFIGS[wIdx];
    for (let iIdx = 0; iIdx < ITEMS_TEMPLATE.length; iIdx++) {
      const tmpl = ITEMS_TEMPLATE[iIdx];
      const itemCode = `${tmpl.code}-${wh.code.slice(3, 6)}`;
      const qty = Math.max(10, tmpl.qty - (wIdx * 25) + ((iIdx * 17) % 50));
      const totalValue = qty * tmpl.cost;

      await InventoryItem.findOneAndUpdate(
        { tenantId, itemCode },
        {
          $set: {
            tenantId,
            itemCode,
            name: `${tmpl.name} (${wh.name.split(" ")[0]})`,
            category: tmpl.category,
            unit: tmpl.unit,
            quantity: qty,
            reorderLevel: tmpl.reorder,
            reorderQuantity: tmpl.reorder * 2,
            unitCost: tmpl.cost,
            totalValue,
            warehouse: wh.name,
            status: qty <= tmpl.reorder ? "low_stock" : "in_stock",
            createdBy: adminId,
          },
        },
        { upsert: true, new: true }
      );
    }
  }
  console.log("✓ Inventory stock items seeded across all 5 regional warehouses.");

  // 3. Seed Inventory Orders across the past 90 days with diverse lifecycle statuses
  console.log("Upserting timeline orders with realistic statuses...");
  const now = Date.now();
  const DAY_MS = 86400000;
  for (let day = 89; day >= 0; day -= 2) {
    const oDate = new Date(now - day * DAY_MS);
    const wh = WAREHOUSE_CONFIGS[day % WAREHOUSE_CONFIGS.length];
    const orderNumber = `ORD-THRU-${day + 1}`;
    const qty = 15 + ((day * 7) % 45);
    const amount = qty * 850;
    const status = STATUSES[Math.floor(day / 2) % STATUSES.length];

    await InventoryOrder.findOneAndUpdate(
      { tenantId, orderNumber },
      {
        $set: {
          tenantId,
          orderNumber,
          customerName: `Regional Hub Client ${day + 1}`,
          orderDate: oDate,
          expectedDeliveryDate: new Date(oDate.getTime() + 3 * DAY_MS),
          items: [
            {
              itemCode: "OPT-LNS-001",
              itemName: "Single Vision 1.56 AR Lens",
              quantity: qty,
              fulfilledQuantity: qty,
              unitPrice: 850,
              totalPrice: amount,
            },
          ],
          totalAmount: amount,
          status,
          warehouse: wh.name,
          createdBy: adminId,
          createdAt: oDate,
          updatedAt: oDate,
        },
      },
      { upsert: true, new: true }
    );
  }
  console.log("✓ Historical orders with balanced lifecycle statuses seeded.");

  // 4. Seed Batches for Batch Status Distribution
  console.log("Upserting inventory batches...");
  const batchStatuses = ["active", "quarantine", "released"];
  for (let bIdx = 0; bIdx < 12; bIdx++) {
    const bNumber = `BAT-2026-${String(bIdx + 1).padStart(3, "0")}`;
    const wh = WAREHOUSE_CONFIGS[bIdx % WAREHOUSE_CONFIGS.length];
    const status = batchStatuses[bIdx % batchStatuses.length];
    await Batch.findOneAndUpdate(
      { tenantId, batchNumber: bNumber },
      {
        $set: {
          tenantId,
          batchNumber: bNumber,
          lotNumber: `LOT-2026-${String(bIdx + 10).padStart(3, "0")}`,
          itemCode: "OPT-LNS-001",
          itemName: "Single Vision 1.56 AR Lens",
          quantity: 200 + bIdx * 50,
          manufactureDate: new Date(now - (bIdx * 10 + 5) * DAY_MS),
          expiryDate: new Date(now + 365 * DAY_MS),
          warehouse: wh.name,
          status,
          bondedWarehouse: false,
          createdBy: adminId,
        },
      },
      { upsert: true, new: true }
    );
  }
  console.log("✓ Inventory batches seeded across active, quarantine, and released.");

  console.log("SUCCESS: All inventory telemetry and stock levels seeded successfully!");
  process.exit(0);
}

seed().catch((err) => {
  console.error("Seeding error:", err);
  process.exit(1);
});

