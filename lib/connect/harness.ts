/**
 * Fixture harness (INT-01, AC-INT-01a): every connector has recorded deliveries in
 * `lib/connect/connectors/<id>/fixtures/*.json` ({ name, source, delivery: { headers, body }, expected }), and the
 * harness runs parse → normalize on each and compares with `expected`. A connector with no fixtures, a
 * normalize outside its own `normalize.ts`, or an output that is not a valid canonical event fails CI
 * (`tests/connect/connectSdk.test.ts`). Server only (reads files).
 */
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalEventProblems, type CanonicalEvent } from "./canonical";
import { connectorProblems, toProviderObject, type Connector, type NormCtx, type RawRequest } from "./sdk";

export type ConnectorFixture = { file: string; name: string; source: string; delivery: { headers?: Record<string, string>; body: unknown }; expected: CanonicalEvent[] };

export const FIXTURE_CTX: NormCtx = { tenantId: "t-fixture", entityId: "t-fixture", connectionId: "c-fixture" };
const CONNECTORS_DIR = path.join(process.cwd(), "lib", "connect", "connectors");

export function loadFixtures(connectorId: string): ConnectorFixture[] {
  const dir = path.join(CONNECTORS_DIR, connectorId, "fixtures");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
}

export function deliveryOf(f: ConnectorFixture): RawRequest {
  const headers = Object.fromEntries(Object.entries(f.delivery.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { headers, body: typeof f.delivery.body === "string" ? f.delivery.body : JSON.stringify(f.delivery.body) };
}

/** parse → normalize for one delivery. */
export function runDelivery(c: Connector, req: RawRequest, ctx: NormCtx = FIXTURE_CTX): CanonicalEvent[] {
  return c.parse(req).flatMap((e) => {
    const obj = toProviderObject(e);
    return obj ? c.normalize(obj, ctx) : [];
  });
}

/** Everything that keeps a connector out of CI: manifest, missing fixtures, invalid or unexpected output. */
export function fixtureProblems(c: Connector, fixtures: ConnectorFixture[]): string[] {
  const id = c.manifest.id;
  const p = connectorProblems(c);
  if (!fs.existsSync(path.join(CONNECTORS_DIR, id, "normalize.ts"))) p.push(`${id}: normalize must live in connectors/${id}/normalize.ts (purity lint, AC-INT-01b)`);
  if (!fixtures.length) p.push(`${id}: no normalize fixtures in connectors/${id}/fixtures (AC-INT-01a)`);
  for (const f of fixtures) {
    let out: CanonicalEvent[];
    try {
      out = runDelivery(c, deliveryOf(f));
    } catch (e) {
      p.push(`${id}/${f.file}: ${(e as Error).message}`);
      continue;
    }
    for (const ev of out) for (const x of canonicalEventProblems(ev)) p.push(`${id}/${f.file}: ${x}`);
    if (!isDeepStrictEqual(out, f.expected)) p.push(`${id}/${f.file}: normalize output differs from expected`);
  }
  return p;
}
