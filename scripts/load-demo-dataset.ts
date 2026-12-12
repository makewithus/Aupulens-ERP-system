import "dotenv/config";
import mongoose from "mongoose";
import { assertScriptTarget } from "./safety";
import { loadKaveriDataset, assertSafeDemoMongoTarget } from "../lib/demo/loadKaveriDataset";
import { DEMO_TENANT_ID } from "../lib/demo/config";

function getArg(prefix: string): string | undefined {
  const match = process.argv.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function main() {
  const mongoUri = process.env.DEMO_MONGODB_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error("Set DEMO_MONGODB_URI or MONGODB_URI before running load-demo-dataset.");
    process.exit(1);
  }

  const targetDb = assertScriptTarget(
    { devOnly: false },
    { ...process.env, MONGODB_URI: mongoUri },
    process.argv,
  );
  assertSafeDemoMongoTarget(mongoUri, targetDb);

  await mongoose.connect(mongoUri);
  try {
    const dbName = mongoose.connection.name;
    assertSafeDemoMongoTarget(mongoUri, dbName);

    const result = await loadKaveriDataset({
      tenantId: getArg("--tenant=") || DEMO_TENANT_ID,
      dataDir: getArg("--data-dir="),
      drop: process.argv.includes("--drop"),
      verify: !process.argv.includes("--no-verify"),
      log: (msg) => console.log(`[demo-loader] ${msg}`),
    });

    console.log(JSON.stringify(result, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("[demo-loader] failed:", err);
  process.exit(1);
});
