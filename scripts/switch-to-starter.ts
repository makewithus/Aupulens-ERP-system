import "dotenv/config";
import { assertScriptTarget } from "./safety";
import dns from "dns";
import mongoose from "mongoose";
import connectDB from "../lib/db";
import { invalidateEntitlementsCache } from "../lib/platform/entitlements/resolve";
import { ORGANIZATION_TIER, PLAN_KEY } from "../lib/constants/statuses";
import { PLAN_DEFINITIONS } from "../lib/platform/entitlements/planCatalog";

try {
  const servers = dns.getServers();
  if (servers.length === 1 && servers[0] === "127.0.0.1") {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
  }
} catch {}

async function run() {
  assertScriptTarget({ devOnly: true });
  await connectDB();
  console.log("Connected to MongoDB:", mongoose.connection.name);

  const starterDef = PLAN_DEFINITIONS[PLAN_KEY.STARTER];
  const starterModules = starterDef?.features?.modules ?? ["admin", "hr", "inventory"];

  // 1. Raw update on organizationentitlements to bypass Mongoose strict schema stripping
  const rawEnt = mongoose.connection.collection("organizationentitlements");
  const entRes = await rawEnt.updateOne(
    { tenantId: "default-tenant" },
    {
      $set: {
        planKey: PLAN_KEY.STARTER,
        effectiveFrom: new Date(),
        assignedAt: new Date(),
        updatedAt: new Date(),
      },
      $unset: {
        pendingChange: "",
        overrides: "",
        modules: "",
        paidAccessEndsAt: "",
      },
    }
  );
  console.log("Raw entitlement updated to Starter:", entRes.modifiedCount);

  // 2. Reset organization tier, enabledModules, maxUsers, and aiCallsPerMonth to Starter limits
  const rawOrg = mongoose.connection.collection("organizations");
  const orgRes = await rawOrg.updateOne(
    { subdomain: "default-tenant" },
    {
      $set: {
        tier: ORGANIZATION_TIER.STARTER,
        "settings.enabledModules": starterModules,
        maxUsers: starterDef.features.maxUsers,
        aiCallsPerMonth: starterDef.features.aiRequestsPerMonth,
        updatedAt: new Date(),
      },
    }
  );
  console.log("Raw organization tier and enabledModules reset to starter:", orgRes.modifiedCount);

  // 3. Clear active platform subscription contract
  const rawSub = mongoose.connection.collection("platformsubscriptions");
  const subRes = await rawSub.deleteMany({
    tenantId: "default-tenant",
  });
  console.log("PlatformSubscriptions cleared:", subRes.deletedCount);

  // 4. Invalidate memory cache
  invalidateEntitlementsCache("default-tenant");

  // Check resolved state
  const checkEnt = await rawEnt.findOne({ tenantId: "default-tenant" });
  console.log("Verified entitlement fields in DB:");
  console.log("  planKey:", checkEnt?.planKey);
  console.log("  overrides:", checkEnt?.overrides);
  console.log("  modules:", checkEnt?.modules);

  const checkOrg = await rawOrg.findOne({ subdomain: "default-tenant" });
  console.log("Verified org enabledModules:", checkOrg?.settings?.enabledModules);

  console.log("SUCCESS: Workspace 'default-tenant' is now reset to Starter with exactly 3 modules:", starterModules);
  await mongoose.connection.close();
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
