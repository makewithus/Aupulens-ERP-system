/**
 * D17(7a): seed bundled country pack data (packs, dated rates, statement templates) into a database.
 *
 * Dry run (default): reports, per collection, documents missing, stored as bundled, and stored differently
 * (drift); writes nothing. `--apply`: inserts only the missing documents; never overwrites a stored one
 * (versioned data: a change ships as a new version). Exit code 1 when drift is found.
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27183/aupulens_test_x npx tsx scripts/country-packs/seed.ts --confirm-db=aupulens_test_x [--apply]
 *
 * Safety: requires `--confirm-db` matching the database in MONGODB_URI (scripts/safety.ts). Production use is
 * the owner's decision and run; Claude runs it only against a disposable local database.
 */
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";
import { applyPackSeed, planPackSeed } from "@/lib/country-packs/seed";

async function main() {
  assertScriptTarget({ devOnly: false });
  const apply = process.argv.includes("--apply");
  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const before = await planPackSeed();
    for (const p of before) {
      console.log(`${p.collection}: ${p.missing.length} missing, ${p.same} as bundled, ${p.drift.length} different${p.drift.length ? ` (${p.drift.join(", ")})` : ""}`);
    }
    if (apply) console.log("inserted:", JSON.stringify(await applyPackSeed()));
    else console.log("Dry run: nothing written. Re-run with --apply to insert the missing documents.");
    if (before.some((p) => p.drift.length)) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
