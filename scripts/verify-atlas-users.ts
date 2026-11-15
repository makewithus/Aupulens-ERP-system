import "dotenv/config";
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;

  const orgs = await db.collection("organizations").find({}, { projection: { subdomain: 1, name: 1, tier: 1, isActive: 1, status: 1 } }).toArray();
  console.log("=== ATLAS ORGANIZATIONS BASELINE ===");
  console.log(`Total Orgs: ${orgs.length}`);
  for (const o of orgs) {
    console.log(`  - Subdomain: "${o.subdomain}" | Name: "${o.name}" | Tier: "${o.tier}" | Active: ${o.isActive} | Status: "${o.status || 'active'}"`);
  }

  const users = await db.collection("users").find({}, { projection: { password: 0, tempToken: 0 } }).toArray();
  console.log("\n=== ATLAS USERS BASELINE ===");
  console.log(`Total Users: ${users.length}`);

  const roles: Record<string, number> = {};
  const tenants: Record<string, number> = {};
  const statuses: Record<string, number> = {};
  let usersWithTempToken = 0;

  for (const u of users) {
    roles[u.role || "UNKNOWN"] = (roles[u.role || "UNKNOWN"] || 0) + 1;
    tenants[u.tenantId || "NONE"] = (tenants[u.tenantId || "NONE"] || 0) + 1;
    statuses[u.status || "active"] = (statuses[u.status || "active"] || 0) + 1;
    if (u.tempToken) usersWithTempToken++;
  }

  console.log("Role distribution:", roles);
  console.log("Tenant distribution:", tenants);
  console.log("Status distribution:", statuses);
  console.log("Users with active tempToken:", usersWithTempToken);

  // Check unique index on organizations and users
  const userIndexes = await db.collection("users").indexes();
  console.log("\nUser Collection Indexes:");
  for (const idx of userIndexes) {
    console.log(`  - ${idx.name}: ${JSON.stringify(idx.key)} (unique: ${!!idx.unique})`);
  }

  const orgIndexes = await db.collection("organizations").indexes();
  console.log("\nOrganization Collection Indexes:");
  for (const idx of orgIndexes) {
    console.log(`  - ${idx.name}: ${JSON.stringify(idx.key)} (unique: ${!!idx.unique})`);
  }

  await mongoose.disconnect();
}

main().catch(err => {
  console.error("Error:", err.message);
  process.exit(1);
});

