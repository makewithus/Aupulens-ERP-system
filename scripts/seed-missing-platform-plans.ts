/**
 * Insert-only migration of the plan catalogue into Plan documents, for databases where the
 * plans collection is empty or partial. Unlike seed-platform-plans.ts (which $sets and would
 * overwrite admin-edited prices), this never touches an existing Plan document.
 *
 * Dry run (default, read-only):  npx tsx scripts/seed-missing-platform-plans.ts
 * Apply:                          npx tsx scripts/seed-missing-platform-plans.ts --apply
 */
import "dotenv/config";
import { assertScriptTarget } from "./safety";
import mongoose from "mongoose";
import connectDB from "../lib/db";
import Plan from "../models/platform/Plan";
import { PLAN_DEFINITIONS } from "../lib/platform/entitlements/planCatalog";
import { PLAN_KEY_LABELS } from "../lib/constants/statuses";

async function main() {
  const apply = process.argv.includes("--apply");
  assertScriptTarget({ devOnly: false });
  await connectDB();
  console.log(`Database: ${mongoose.connection.name} (${apply ? "APPLY" : "dry run, no writes"})`);

  for (const [key, def] of Object.entries(PLAN_DEFINITIONS)) {
    const existing = await Plan.findOne({ key }).select("priceMonthly priceYearly").lean();
    if (existing) {
      const differs = existing.priceMonthly !== def.priceMonthly || existing.priceYearly !== def.priceYearly;
      console.log(`SKIP   ${key}: exists (₹${existing.priceMonthly}/mo, ₹${existing.priceYearly}/yr)${differs ? " — differs from catalogue, left unchanged" : ""}`);
      continue;
    }
    console.log(`INSERT ${key}: ₹${def.priceMonthly}/mo, ₹${def.priceYearly}/yr${def.isCustom ? " (custom template)" : ""}`);
    if (apply) {
      await Plan.updateOne(
        { key },
        {
          $setOnInsert: {
            key,
            name: PLAN_KEY_LABELS[key as keyof typeof PLAN_KEY_LABELS],
            priceMonthly: def.priceMonthly,
            priceYearly: def.priceYearly,
            billingCycleOptions: ["monthly", "yearly"],
            isCustom: def.isCustom ?? false,
            basedOnPlanKey: def.basedOnPlanKey,
            features: def.features,
            active: true,
          },
        },
        { upsert: true },
      );
    }
  }
  await mongoose.connection.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
