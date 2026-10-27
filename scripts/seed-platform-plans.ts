/**
 * Idempotent upsert of the source-doc §8 plan catalogue
 * (lib/platform/entitlements/planCatalog.ts — the single source of truth
 * both this script and scripts/seed-platform-demo.ts read from).
 *
 * OVERWRITES administrator-edited plan prices and limits, so it is development-only. For routine production
 * setup use scripts/seed-missing-platform-plans.ts (insert-only, never touches an existing plan).
 *
 * Usage (non-production): npx tsx scripts/seed-platform-plans.ts --confirm-db=<database>
 * Exceptional production use only (e.g. a deliberate catalogue reset), with ALL of:
 *   1. written approval from the billing/plan owner listing the plans to be reset;
 *   2. a fresh backup/export of the `plans` collection taken just before the run;
 *   3. npx tsx scripts/seed-platform-plans.ts --confirm-db=<production database> --approved-production-plan-overwrite
 *   4. afterwards, re-check plan prices in the admin UI against the approval.
 */
import "dotenv/config";
import { assertScriptTarget } from "./safety";
import mongoose from "mongoose";
import connectDB from "../lib/db";
import { seedPlans } from "../lib/platform/entitlements/planCatalog";

async function main() {
  assertScriptTarget({ devOnly: true, productionOverrideFlag: "--approved-production-plan-overwrite" });
  await connectDB();
  await seedPlans();
  console.log("Seeded all plans.");
  await mongoose.connection.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
