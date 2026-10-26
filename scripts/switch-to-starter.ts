import "dotenv/config";
import dns from "dns";
import mongoose from "mongoose";
import connectDB from "../lib/db";
import Organization from "../models/admin/Organization";
import OrganizationEntitlement from "../models/platform/OrganizationEntitlement";
import PlatformSubscription from "../models/platform/PlatformSubscription";
import { invalidateEntitlementsCache } from "../lib/platform/entitlements/resolve";
import { ORGANIZATION_TIER, PLAN_KEY } from "../lib/constants/statuses";

try {
  const servers = dns.getServers();
  if (servers.length === 1 && servers[0] === "127.0.0.1") {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
  }
} catch {}

async function run() {
  await connectDB();
  console.log("Connected to MongoDB:", mongoose.connection.name);

  // 1. Reset entitlement to starter and clear pending changes
  const entRes = await OrganizationEntitlement.updateOne(
    { tenantId: "default-tenant" },
    {
      $set: {
        planKey: PLAN_KEY.STARTER,
        effectiveFrom: new Date(),
        updatedAt: new Date(),
      },
      $unset: { pendingChange: "" },
    }
  );
  console.log("Entitlement updated to Starter:", entRes.modifiedCount);

  // 2. Reset organization tier
  const orgRes = await Organization.updateOne(
    { subdomain: "default-tenant" },
    {
      $set: {
        tier: ORGANIZATION_TIER.STARTER,
        updatedAt: new Date(),
      },
    }
  );
  console.log("Organization tier reset to starter:", orgRes.modifiedCount);

  // 3. Clear active platform subscription contract
  const subRes = await PlatformSubscription.deleteMany({
    tenantId: "default-tenant",
  });
  console.log("PlatformSubscriptions cleared:", subRes.deletedCount);

  // 4. Invalidate memory cache
  invalidateEntitlementsCache("default-tenant");

  console.log("SUCCESS: Workspace 'default-tenant' is now reset to Starter plan!");
  await mongoose.connection.close();
  process.exit(0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
