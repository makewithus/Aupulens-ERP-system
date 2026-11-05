/**
 * Parses every AI source file and finds database calls with no tenantId in their filter, following a filter variable or
 * helper to where it is built. AI_TOOLS must stay fully scoped. The other files have reviewed exceptions (a record already
 * loaded with its tenant, a run or event id the server created, or a job that sweeps all tenants): the counts below may
 * only go down, so a new unscoped query fails here until someone reviews it. A source check, not a data check.
 */
import { describe, it, expect } from "vitest";
import ts from "typescript";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const METHODS = new Set(["find", "findOne", "findById", "findByIdAndUpdate", "findByIdAndDelete", "findOneAndUpdate", "findOneAndDelete", "updateOne", "updateMany", "deleteOne", "deleteMany", "countDocuments", "aggregate", "distinct", "exists", "replaceOne"]);
const NOT_MODELS = new Set(["Array", "Object", "Promise", "JSON", "Math", "Date", "Number", "String", "Map", "Set"]);
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : []; });
const posix = (p: string) => p.split("\\").join("/");

function unscopedCalls(files: string[]) {
  const counts: Record<string, number> = {};
  const details: string[] = [];
  let total = 0;
  for (const file of files) {
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    // Everything that defines a name in this file: variables and functions. A filter passed by name counts as scoped when its
    // definition mentions tenantId, directly or through another name it uses (e.g. { ...base } or chatFilter(scope)).
    const defs = new Map<string, string[]>();
    const collect = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) defs.set(n.name.text, [...(defs.get(n.name.text) ?? []), n.initializer.getText(sf)]);
      if (ts.isFunctionDeclaration(n) && n.name) defs.set(n.name.text, [...(defs.get(n.name.text) ?? []), n.getText(sf)]);
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const mentionsTenant = (code: string, seen = new Set<string>()): boolean => {
      if (/tenantId/.test(code)) return true;
      return [...code.matchAll(/\b[a-zA-Z_]\w*\b/g)].some(([name]) => {
        if (seen.has(name) || !defs.has(name)) return false;
        seen.add(name);
        return defs.get(name)!.some((d) => mentionsTenant(d, seen));
      });
    };
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && METHODS.has(n.expression.name.text)) {
        const recv = n.expression.expression.getText(sf);
        if ((/^\(?[A-Z][A-Za-z0-9]+( as any)?\)?$/.test(recv) || /[Mm]odel$/.test(recv)) && !NOT_MODELS.has(recv)) {
          total++;
          // Only the filter counts (distinct takes it second): an update body naming tenantId doesn't scope a query.
          const filter = n.arguments[n.expression.name.text === "distinct" ? 1 : 0]?.getText(sf) ?? "";
          if (!mentionsTenant(filter)) {
            const key = posix(file);
            counts[key] = (counts[key] ?? 0) + 1;
            details.push(`${key}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${recv}.${n.expression.name.text}(${filter.replace(/\s+/g, " ").slice(0, 70)})`);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { counts, total, details };
}

const AI_TOOLS = walk("lib/aiRuntime/tools");
const ALL_AI = [...walk("lib/aiRuntime"), ...walk("lib/ai"), ...walk("app/api/ai"), "app/api/sales/ai-memory-query/route.ts", "app/api/inventory/ai-memory-query/route.ts"];

const REVIEWED: Record<string, number> = {
  "app/api/ai/memory/route.ts": 2,
  "app/api/ai/usage/route.ts": 1,
  "lib/ai/customerDraft.ts": 3,
  "lib/ai/modelHealth.ts": 1,
  "lib/ai/tenantAi.ts": 1,
  "lib/aiRuntime/audit/auditTrace.ts": 4,
  "lib/aiRuntime/controls/definitions.ts": 1,
  "lib/aiRuntime/learning/learningStore.ts": 1,
  "lib/aiRuntime/nl/explain.ts": 1,
  "lib/aiRuntime/reconciliation/definitions.ts": 1,
  "lib/aiRuntime/runtime/eventBus.ts": 3,
  "lib/aiRuntime/schedules/ownership.ts": 1,
  "lib/aiRuntime/workflows/ai-01-document-ingestion/index.ts": 1,
  "lib/aiRuntime/workflows/ai-02-ledger-classification/index.ts": 3,
  "lib/aiRuntime/workflows/ai-03-bank-reconciliation/index.ts": 1,
  "lib/aiRuntime/workflows/ai-03-bank-reconciliation/position.ts": 1,
  "lib/aiRuntime/workflows/ai-04-expense-intelligence/index.ts": 1,
  "lib/aiRuntime/workflows/ai-06-payables-operations/index.ts": 1,
  "lib/aiRuntime/workflows/ai-07-accrual-intelligence/index.ts": 2,
  "lib/aiRuntime/workflows/ai-08-prepaid-schedule/index.ts": 3,
  "lib/aiRuntime/workflows/ai-09-revenue-recognition/index.ts": 2,
  "lib/aiRuntime/workflows/ai-10-fixed-asset/index.ts": 5,
};

describe("tenant scope of AI database calls", () => {
  it("scans a meaningful number of calls", () => {
    expect(unscopedCalls(ALL_AI).total).toBeGreaterThan(600);
  });

  it("no new unscoped call appears in any AI file", () => {
    const { counts } = unscopedCalls(ALL_AI);
    const grew = Object.entries(counts).filter(([file, n]) => n > (REVIEWED[file] ?? 0)).map(([file, n]) => `${file}: ${n} (reviewed ${REVIEWED[file] ?? 0})`);
    expect(grew).toEqual([]);
  });

  it("the runtime's tool layer has no unreviewed exception", () => {
    expect(Object.keys(unscopedCalls(AI_TOOLS).counts).filter((f) => !REVIEWED[f])).toEqual([]);
  });
});
