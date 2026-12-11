import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationProject, MigrationRun } from "@/models/admin/MigrationV2";
import { viewFor, MIGRATION_V2_SCREENS } from "@/components/migration/v2";
import { POST as createProject } from "@/app/api/migration/v2/projects/route";
import { GET as getProject } from "@/app/api/migration/v2/projects/[id]/route";
import { POST as uploadRoute } from "@/app/api/migration/v2/projects/[id]/files/route";
import { POST as completeRoute } from "@/app/api/migration/v2/projects/[id]/files/complete/route";
import { POST as validateRoute } from "@/app/api/migration/v2/projects/[id]/validate/route";
import { POST as dryRunRoute } from "@/app/api/migration/v2/projects/[id]/dry-run/route";
import { GET as reconRoute } from "@/app/api/migration/v2/projects/[id]/recon/route";

const run = promisify(execFile);
const TENANT = "mig12-tenant";
const USER = "64b000000000000000000012";
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const json = async (res: Response) => (await res.json()).data;
const TALLY = `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>
<TALLYMESSAGE><LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT><OPENINGBALANCE>-5000.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Capital"><PARENT>Capital Account</PARENT><OPENINGBALANCE>5000.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;

/** What the project page shows after a reload (same calls as the screen). */
async function screenView(id: string) {
  const p = await json(await getProject(new Request("http://x"), params(id)));
  const recon = await json(await reconRoute(new NextRequest("http://x"), params(id)));
  return viewFor(p.project.status, p.project.validation?.blockers ?? 0, recon.run);
}

describe("MIG-12: migration v2 screen flow", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationRun.init()]);
    currentSession = { user: { id: USER, role: "admin", tenantId: TENANT } };
  });
  afterAll(async () => {
    const db = mongoose.connection.db!;
    const dbs = (await db.admin().listDatabases()).databases.map((d) => d.name).filter((n) => n.startsWith(`${db.databaseName}_mig_`));
    for (const n of dbs) await mongoose.connection.useDb(n).dropDatabase();
    await db.dropDatabase();
  });

  it("AC-MIG-12a: a clean Tally file reaches the dry-run report in at most 3 screens", async () => {
    const screens = ["list"]; // screen 1: /migration/v2, "Create and upload"
    const created = await createProject(new NextRequest("http://x", { method: "POST", body: JSON.stringify({ name: "Tally FY26", sourceSystem: "tally", cutoverDate: "2025-10-01" }) }));
    expect(created.status).toBe(201);
    const id = String((await json(created))._id);
    screens.push(await screenView(id)); // screen 2: the project page

    const up = await uploadRoute(new NextRequest(`http://x?name=tally.xml`, { method: "POST", body: TALLY }), params(id));
    expect(up.status).toBe(201);
    expect(await screenView(id)).toBe(screens.at(-1)); // still screen 2

    // "Check and dry run": validate, then queue the dry run; the worker runs it in the sandbox.
    expect(await json(await validateRoute(new Request("http://x", { method: "POST" }), params(id)))).toMatchObject({ blockers: 0, status: "validated" });
    const runId = String((await json(await dryRunRoute(new Request("http://x", { method: "POST" }), params(id)))).runId);
    screens.push(await screenView(id)); // screen 3: the report (queued, then filled)
    await run("npx", ["tsx", "scripts/migration/dry-run.ts", `--run=${runId}`, `--confirm-db=${mongoose.connection.name}`], { env: process.env, shell: process.platform === "win32", timeout: 120_000 });
    expect(await screenView(id)).toBe("report");
    const recon = await json(await reconRoute(new NextRequest("http://x"), params(id)));
    expect(recon).toMatchObject({ status: "dry_run_passed", run: { status: "passed" } });
    expect(recon.lines.some((l: { check: string }) => l.check === "tb")).toBe(true);

    expect(screens).toEqual(["list", "upload", "report"]);
    expect(new Set(screens).size).toBeLessThanOrEqual(MIGRATION_V2_SCREENS.length);
  }, 180_000);

  it("refuses to record a direct upload whose blob is not under this tenant and project", async () => {
    const p = await MigrationProject.create({ tenantId: TENANT, name: "Direct", sourceSystem: "tally", owner: USER });
    const res = await completeRoute(new Request("http://x", { method: "POST", body: JSON.stringify({ name: "a.xml", blobName: `other-tenant/${p._id}/123e4567-e89b-42d3-a456-426614174000` }) }), params(p._id));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("BAD_BLOB");
  });
});
