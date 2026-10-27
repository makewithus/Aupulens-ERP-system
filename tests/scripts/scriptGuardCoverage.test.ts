/**
 * Every script that connects to MongoDB and writes must call scripts/safety.ts's assertScriptTarget before it
 * connects, unless it is listed below with the reason it is exempt. A new unguarded writer fails this test.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

const ROOT = path.resolve(__dirname, "../../scripts");
const CONNECT = /connectDB\(\)|mongoose\.connect\(|new MongoClient\(|createConnection\(/;
const WRITE = /\b(?:deleteMany|deleteOne|findOneAndDelete|dropDatabase|dropCollection|dropIndex|updateMany|updateOne|findOneAndUpdate|findByIdAndUpdate|replaceOne|insertMany|insertOne|bulkWrite|createIndex|syncIndexes)\(|\.create\(|\.save\(|seed[A-Z]\w*\(|ensureChartOfAccounts\(/;

/** Writers allowed without assertScriptTarget, each with its own reason. */
const EXEMPT: Record<string, string> = {
  "qa-browser-seed.ts": "own guard: refuses anything but a local *browser_qa* database",
  "hsn-gst-browser-acceptance.js": "own guard: refuses anything but a local *browser_qa* database (plain JS, cannot import the TS helper)",
  "verify-ai-usage-browser.mjs": "hardcoded local aupulens_test_* database; never reads MONGODB_URI",
  "migrations/reconcile-concurrent-migration.cjs": "own guard (CommonJS): dry-run by default; --apply requires --confirm-db matching the target",
};
/** Guarded only in their `require.main === module` CLI block, because tests import their exported function. */
const CLI_BLOCK_GUARDED = new Set(["seed-platform-sarvam-cost-rates.ts"]);
const DEV_ONLY = ["seed-demo.ts", "seed-platform-demo.ts", "verify-policy-loop.ts", "reset-platform-demo.ts", "seed-invoices.ts", "switch-to-starter.ts"];
/** Overwrite existing configuration: development-only, with a script-specific approved-production override. */
const OVERWRITES_CONFIG = ["seed-platform-plans.ts", "seed-platform-org-types.ts", "seed-platform-roles.ts"];

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|js|mjs|cjs)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}
const scripts = walk(ROOT).map((file) => ({ rel: path.relative(ROOT, file).split(path.sep).join("/"), code: stripComments(fs.readFileSync(file, "utf8")) }))
  .filter((s) => s.rel !== "safety.ts" && CONNECT.test(s.code) && WRITE.test(s.code));

describe("database-writing scripts are guarded", () => {
  it("finds the expected set of writers (sanity)", () => expect(scripts.length).toBeGreaterThanOrEqual(35));

  it.each(scripts.map((s) => [s.rel, s.code] as const))("%s", (rel, code) => {
    if (EXEMPT[rel]) return;
    const guard = code.search(/assertScriptTarget\(\{ devOnly: (?:true|false)[ ,}]/);
    expect(guard, `${rel} must call assertScriptTarget`).toBeGreaterThanOrEqual(0);
    if (CLI_BLOCK_GUARDED.has(rel)) {
      expect(code.slice(code.indexOf("require.main === module"))).toMatch(/assertScriptTarget\(/);
    } else {
      expect(guard, `${rel} must check its target before connecting`).toBeLessThan(code.search(CONNECT));
    }
  });

  it.each(DEV_ONLY)("%s is development-only", (rel) =>
    expect(scripts.find((s) => s.rel === rel)?.code).toMatch(/assertScriptTarget\(\{ devOnly: true \}\)/));

  it.each(OVERWRITES_CONFIG)("%s is development-only unless its own approved-production flag is passed", (rel) =>
    expect(scripts.find((s) => s.rel === rel)?.code).toMatch(/assertScriptTarget\(\{ devOnly: true, productionOverrideFlag: "--approved-production-[a-z-]+-overwrite" \}\)/));

  it("the reconcile migration checks the --apply confirmation before connecting", () => {
    const code = scripts.find((s) => s.rel === "migrations/reconcile-concurrent-migration.cjs")!.code;
    expect(code).toMatch(/includes\('--apply'\)\)[\s\S]*--confirm-db=/);
    expect(code.indexOf("--confirm-db=")).toBeLessThan(code.indexOf("new MongoClient("));
  });

  it("exemptions still exist (remove stale entries)", () => {
    for (const rel of Object.keys(EXEMPT)) expect(scripts.some((s) => s.rel === rel), rel).toBe(true);
  });
});
