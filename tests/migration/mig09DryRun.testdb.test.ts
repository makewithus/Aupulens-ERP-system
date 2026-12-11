import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationMap, MigrationProject, MigrationRecon, MigrationRun, MigrationStaging } from "@/models/admin/MigrationV2";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { sandboxDbName } from "@/lib/migration/v2/dryRun";
import { resolveInStartingChart } from "@/lib/accounting/startingChart";
import { POST as dryRunRoute } from "@/app/api/migration/v2/projects/[id]/dry-run/route";
import { GET as reconRoute } from "@/app/api/migration/v2/projects/[id]/recon/route";

const run = promisify(execFile);
const TENANT = "mig09-tenant";
const USER = "64b000000000000000000009";

async function* bytes(b: string) {
  yield Buffer.from(b);
}
const upload = (projectId: unknown, name: string, body: string, entityType: string | null = null) =>
  addProjectFile({ tenantId: TENANT, projectId: String(projectId), userId: USER, name, entityType, body: bytes(body) });

/** Starts the worker CLI as production would: MONGODB_URI is the live database. */
async function worker(runId: string) {
  const live = mongoose.connection.name;
  const { stdout } = await run("npx", ["tsx", "scripts/migration/dry-run.ts", `--run=${runId}`, `--confirm-db=${live}`], {
    env: { ...process.env, MONGODB_URI: process.env.MONGODB_URI! },
    shell: process.platform === "win32",
    timeout: 120_000,
  });
  return stdout;
}

/** Live-database operations recorded by the profiler on anything that is not a migration_* collection. */
async function liveBusinessOps(since: Date) {
  const db = mongoose.connection.db!;
  const ops = await db.collection("system.profile").find({ ts: { $gte: since } }).project({ ns: 1, op: 1 }).toArray();
  return ops.filter((o) => {
    const coll = String(o.ns).slice(db.databaseName.length + 1);
    return String(o.ns).startsWith(`${db.databaseName}.`) && !coll.startsWith("migration_") && !coll.startsWith("system.") && coll !== "$cmd";
  });
}

async function dryRun(projectId: unknown) {
  const id = String(projectId);
  const queued = await dryRunRoute(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ id }) });
  expect(queued.status).toBe(202);
  const runId = String((await queued.json()).data.runId);
  const again = await dryRunRoute(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ id }) });
  expect(again.status).toBe(409); // one active run per project
  const db = mongoose.connection.db!;
  await db.command({ profile: 2 });
  const since = new Date();
  try {
    await worker(runId);
  } finally {
    await db.command({ profile: 0 });
  }
  const recon = await (await reconRoute(new NextRequest("http://x"), { params: Promise.resolve({ id }) })).json();
  return { runId, since, recon: recon.data as { status: string; run: { status: string; sandboxDb: string }; lines: Array<{ check: string; key: string; sourceMinor: number; aupulensMinor: number; differenceMinor: number; contributing: string[] }> } };
}

describe("MIG-09: dry run and reconciliation (§65.5)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init(), MigrationRun.init(), MigrationRecon.init()]);
  });
  beforeEach(async () => {
    currentSession = { user: { id: USER, role: "admin", tenantId: TENANT } };
    await Promise.all([MigrationProject, MigrationStaging, MigrationMap, MigrationRun, MigrationRecon, MigrationFile].map((m) => (m as unknown as mongoose.Model<unknown>).deleteMany({})));
  });
  afterAll(async () => {
    const db = mongoose.connection.db!;
    const dbs = (await db.admin().listDatabases()).databases.map((d) => d.name).filter((n) => n.startsWith(`${db.databaseName}_mig_`));
    for (const n of dbs) await mongoose.connection.useDb(n).dropDatabase();
    await db.dropDatabase();
  });

  it("AC-MIG-09a: the dry run posts only in the sandbox (zero live business operations) and a clean report passes", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Sheets", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
    await upload(project._id, "accounts.csv", "Account code,Account name,Account class,Opening balance\n1001,Cash,cash,5000.00\n3001,Capital,share_capital,(5590.00)\n", "account");
    await upload(project._id, "parties.csv", "Kind,Party code,Party name,Opening balance\ncustomer,C1,Shah,1180.00\nvendor,V1,Mehta,(590.00)\n", "party");
    await upload(project._id, "open.csv", "Kind,Document number,Party code,Document date,Total,Amount due\ninvoice,INV-1,C1,15/09/2025,1180.00,1180.00\nbill,B-1,V1,20/09/2025,590.00,590.00\n", "open_item");
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "validated", blockers: 0 });

    const { recon, since } = await dryRun(project._id);
    expect(await liveBusinessOps(since)).toEqual([]);
    expect(recon.run).toMatchObject({ status: "passed", sandboxDb: sandboxDbName(mongoose.connection.name, String(project._id)) });
    expect(recon.status).toBe("dry_run_passed");
    expect(recon.lines.filter((l) => l.differenceMinor !== 0)).toEqual([]);
    expect(recon.lines.find((l) => l.check === "ar" && l.key === "open_items")).toMatchObject({ sourceMinor: 118000, aupulensMinor: 118000 });

    // The journal is in the sandbox; the live database holds no business data.
    const sandbox = mongoose.connection.useDb(recon.run.sandboxDb);
    expect(await sandbox.collection("journalentries").countDocuments({ tenantId: TENANT, origin: "opening_balance" })).toBe(1);
    expect(await mongoose.connection.db!.collection("journalentries").countDocuments({})).toBe(0);
  }, 180_000);

  it("AC-MIG-09b: a Tally ledger mapped to the wrong group shows a TB difference on exactly two accounts, and the run fails", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Tally", sourceSystem: "tally", owner: USER, cutoverDate: new Date("2025-10-01") });
    await upload(project._id, "tally.xml", `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>
<TALLYMESSAGE><LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT><OPENINGBALANCE>-5000.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Capital"><PARENT>Capital Account</PARENT><OPENINGBALANCE>4700.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Rent"><PARENT>Indirect Expenses</PARENT><OPENINGBALANCE>-300.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Sales"><PARENT>Sales Accounts</PARENT><OPENINGBALANCE>600.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`);
    // Rent (an expense) mapped to the receivables control account.
    const arCode = resolveInStartingChart().rows.find((r) => (r as { accountClass?: string }).accountClass === "trade_receivable")!.code;
    await MigrationMap.create({ tenantId: TENANT, projectId: project._id, kind: "account", version: 1, entries: [{ from: "Rent", to: arCode }], createdBy: USER });
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "validated" });

    const { recon, since } = await dryRun(project._id);
    expect(await liveBusinessOps(since)).toEqual([]);
    expect(recon.run.status).toBe("failed");
    expect(recon.status).toBe("validated");
    const tbDiffs = recon.lines.filter((l) => l.check === "tb" && l.differenceMinor !== 0);
    const suspense = recon.lines.find((l) => l.check === "suspense")!;
    expect(tbDiffs.map((l) => [l.key, l.differenceMinor]).sort()).toEqual([[arCode, -30000], [suspense.key, 30000]].sort());
    expect(suspense).toMatchObject({ aupulensMinor: 30000, differenceMinor: 30000, contributing: ["Rent (WRONG_GROUP)"] });
  }, 180_000);
});
