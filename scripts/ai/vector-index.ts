/**
 * PLT-11 (Cross-module 03 p. 15): Atlas Vector Search index for the semantic index (AiEmbedding,
 * filtered on tenantId, module and model).
 *
 *   npx tsx scripts/ai/vector-index.ts --dims=1536                       prints the definition, connects to nothing
 *   npx tsx scripts/ai/vector-index.ts --dims=1536 --apply --confirm-db=<db>   creates it (OWNER only, Atlas)
 *
 * `--dims` must equal the serving embed model's dimension (AiEmbedding.dim). Without the index, retrieval
 * falls back to cosine over the tenant's rows (lib/ai/rag.ts), so this is a performance step, not a gate.
 */
import mongoose from "mongoose";
import { assertScriptTarget } from "../safety";
import { vectorIndexDefinition } from "../../lib/ai/rag";

async function main() {
  const dims = Number(process.argv.find((a) => a.startsWith("--dims="))?.slice(7));
  if (!Number.isInteger(dims) || dims <= 0) throw new Error("Pass --dims=<embedding dimension>, e.g. --dims=1536.");
  const definition = vectorIndexDefinition(dims);
  if (!process.argv.includes("--apply")) {
    console.log(JSON.stringify(definition, null, 2));
    console.log("Dry run: nothing created. Add --apply --confirm-db=<db> to create it.");
    return;
  }
  assertScriptTarget({ devOnly: false });
  await mongoose.connect(process.env.MONGODB_URI!);
  try {
    const collection = mongoose.connection.collection("aiembeddings");
    const existing = await collection.listSearchIndexes(definition.name).toArray();
    if (existing.length) await collection.updateSearchIndex(definition.name, definition.definition);
    else await collection.createSearchIndex(definition);
    console.log(`${existing.length ? "Updated" : "Created"} search index ${definition.name} (${dims} dims).`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
