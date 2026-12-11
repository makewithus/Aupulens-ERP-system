import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import { addProjectFile, STAGING_BATCH } from "@/lib/migration/v2/staging";
import { transitionProject } from "@/lib/migration/v2/projects";
import { azureBlobBackend, storeMigrationFile } from "@/lib/migration/v2/fileStore";
import { CsvStream, csvRows } from "@/lib/parse/csv";
import { POST as createProject } from "@/app/api/migration/v2/projects/route";
import { POST as uploadFile } from "@/app/api/migration/v2/projects/[id]/files/route";
import { GET as getMap, PUT as putMap } from "@/app/api/migration/v2/projects/[id]/maps/[kind]/route";

const TENANT = "mig03-tenant";
const USER = "64b000000000000000000003";

async function newProject(name = "Tally FY25") {
  return MigrationProject.create({ tenantId: TENANT, name, sourceSystem: "excel_csv", owner: USER });
}

async function* bytes(text: string) {
  yield Buffer.from(text);
}

describe("MIG-03: staging, projects and maps (§65.8)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
  });
  beforeEach(async () => {
    currentSession = { user: { id: USER, role: "admin", tenantId: TENANT } };
    await Promise.all([MigrationProject.deleteMany({}), MigrationFile.deleteMany({}), MigrationStaging.deleteMany({}), MigrationMap.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
  });

  it("AC-MIG-03a: a 300,000-row CSV streams into staging with RSS under 512 MB and no row cap", async () => {
    const project = await newProject();
    const ROWS = 300_000;
    async function* bigCsv() {
      yield Buffer.from("code,name,amount,date,gstin\n");
      for (let i = 0; i < ROWS; i += 5000) {
        let chunk = "";
        for (let j = i; j < i + 5000; j++) chunk += `C${j},"Shah & Sons ${j}","1,18,000.00 Dr",01/04/2025,27AAAPS${String(j).padStart(4, "0")}C1Z5\n`;
        yield Buffer.from(chunk);
      }
    }
    let peakRss = process.memoryUsage().rss;
    const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);
    const started = Date.now();
    const file = await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "parties.csv", entityType: "customer", body: bigCsv() }).finally(() => clearInterval(sampler));
    console.info(`MIG-03 300k rows staged in ${Date.now() - started} ms, peak RSS ${Math.round(peakRss / 1024 ** 2)} MB`);

    expect(file.stage).toMatchObject({ status: "staged", rows: ROWS, withIssues: 0 });
    expect(peakRss).toBeLessThan(512 * 1024 ** 2);
    expect(await MigrationStaging.countDocuments({ tenantId: TENANT, projectId: project._id })).toBe(ROWS);
    const last = await MigrationStaging.findOne({ tenantId: TENANT, "fields.code": `C${ROWS - 1}` }).lean();
    expect(last?.fields).toMatchObject({ name: `Shah & Sons ${ROWS - 1}`, amount: "1,18,000.00 Dr" });
    expect(last?.lineage.row).toBe(ROWS + 1);
    expect(file.size).toBeGreaterThan(20 * 1024 ** 2);
    expect(STAGING_BATCH).toBe(1000);
  }, 600_000);

  it("staging is idempotent per file, keeps files apart, records issues, and the file record is immutable", async () => {
    const project = await newProject();
    const csv = "code,name\nA1,Alpha\nA2,Beta,extra\n\n";
    const first = await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "a.csv", entityType: "customer", body: bytes(csv) });
    await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "a-again.csv", entityType: "customer", body: bytes(csv) });
    expect(await MigrationStaging.countDocuments({ projectId: project._id })).toBe(2);
    await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "b.csv", entityType: "customer", body: bytes("code,name\nB1,Gamma\n") });
    expect(await MigrationStaging.countDocuments({ projectId: project._id })).toBe(3);
    const bad = await MigrationStaging.findOne({ projectId: project._id, "fields.code": "A2" }).lean();
    expect(bad).toMatchObject({ status: "issues", issues: [{ code: "COLUMN_COUNT" }] });

    const doc = await MigrationFile.findById(first._id);
    doc!.sha256 = "tampered";
    doc!.ref = "gridfs:000000000000000000000000";
    await doc!.save();
    const again = await MigrationFile.findById(first._id).lean();
    expect(again?.sha256).toBe(first.sha256);
    expect(again?.ref).toBe(first.ref);
  });

  it("status moves only along the allowed path; a new file sends a validated project back to staging", async () => {
    const project = await newProject();
    await expect(transitionProject(TENANT, String(project._id), "approved", USER)).rejects.toMatchObject({ status: 409, code: "INVALID_TRANSITION" });
    await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "a.csv", entityType: "customer", body: bytes("code\nX\n") });
    expect((await MigrationProject.findById(project._id).lean())?.status).toBe("staging");
    await transitionProject(TENANT, String(project._id), "validated", USER);
    await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "b.csv", entityType: "customer", body: bytes("code\nY\n") });
    const p = await MigrationProject.findById(project._id).lean();
    expect(p?.status).toBe("staging");
    expect(p?.statusHistory.map((h) => `${h.from}>${h.to}`)).toEqual(["draft>staging", "staging>validated", "validated>staging"]);
    await expect(transitionProject("other-tenant", String(project._id), "validated", USER)).rejects.toMatchObject({ status: 404 });
  });

  it("routes: create a project, upload by streamed body, refuse unknown sources, version maps", async () => {
    const created = await createProject(new NextRequest("http://x/api/migration/v2/projects", { method: "POST", body: JSON.stringify({ name: "Zoho", sourceSystem: "excel_csv", cutoverDate: "2025-04-01" }) }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data._id as string;
    const dup = await createProject(new NextRequest("http://x/api/migration/v2/projects", { method: "POST", body: JSON.stringify({ name: "Zoho", sourceSystem: "excel_csv" }) }));
    expect(dup.status).toBe(409);

    const params = { params: Promise.resolve({ id }) };
    const up = await uploadFile(new NextRequest(`http://x/api/migration/v2/projects/${id}/files?name=items.csv&entityType=item`, { method: "POST", body: "sku,name\nS1,Bolt\n" }), params);
    expect(up.status).toBe(201);
    const upBody = await up.json();
    expect(upBody.data.stage).toMatchObject({ status: "staged", rows: 1 });
    expect(upBody.data.ref).toBeUndefined();
    const pdf = await uploadFile(new NextRequest(`http://x/api/migration/v2/projects/${id}/files?name=x.pdf`, { method: "POST", body: "%PDF-1.7" }), params);
    expect(pdf.status).toBe(422);
    expect(await MigrationFile.countDocuments({ projectId: id })).toBe(1);

    const mapParams = { params: Promise.resolve({ id, kind: "account" }) };
    for (const entries of [[{ from: "Cash", to: "111110" }], [{ from: "Cash", to: "111120" }]]) {
      const r = await putMap(new NextRequest(`http://x/m`, { method: "PUT", body: JSON.stringify({ entries }) }), mapParams);
      expect(r.status).toBe(201);
    }
    const latest = await (await getMap(new NextRequest(`http://x/m`), mapParams)).json();
    expect(latest.data).toMatchObject({ version: 2, entries: [{ to: "111120" }] });
    const v1 = await (await getMap(new NextRequest(`http://x/m?version=1`), mapParams)).json();
    expect(v1.data.entries[0].to).toBe("111110");

    currentSession = { user: { id: USER, role: "admin", tenantId: "other-tenant" } };
    expect((await getMap(new NextRequest(`http://x/m`), mapParams)).status).toBe(404);
  });

  it("Azure Blob backend writes 4 MB blocks then the block list, and reads the blob back", async () => {
    const blocks = new Map<string, Buffer>();
    let committed: string[] = [];
    const fake = vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      expect(u.searchParams.get("sig")).toBe("s");
      if (u.searchParams.get("comp") === "block") { blocks.set(u.searchParams.get("blockid")!, Buffer.from(init!.body as Buffer)); return new Response(null, { status: 201 }); }
      if (u.searchParams.get("comp") === "blocklist") { committed = [...String(init!.body).matchAll(/<Latest>([^<]+)<\/Latest>/g)].map((m) => m[1]); return new Response(null, { status: 201 }); }
      return new Response(Buffer.concat(committed.map((id) => blocks.get(id)!)), { status: 200 });
    });
    const backend = azureBlobBackend("https://acct.blob.core.windows.net/mig?sv=1&sig=s", fake as unknown as typeof fetch);
    const big = Buffer.alloc(9 * 1024 * 1024, 65);
    async function* parts() { for (let i = 0; i < big.length; i += 1024 * 1024) yield big.subarray(i, i + 1024 * 1024); }
    const stored = await storeMigrationFile({ tenantId: "t1", projectId: "p1" }, parts(), backend);
    expect(stored).toMatchObject({ storage: "azure_blob", size: big.length, encoding: "utf-8" });
    expect(committed).toHaveLength(3);
    const back: Buffer[] = [];
    for await (const c of backend.get(stored.ref)) back.push(Buffer.from(c));
    expect(Buffer.concat(back).equals(big)).toBe(true);
  });

  it("CsvStream gives the same rows whatever the chunk size", () => {
    const text = 'a,"b ""q"", c",d\r\n1,"multi\r\nline",3\n"x",,\r\nlast,row';
    const csv = new CsvStream();
    const rows: string[][] = [];
    for (const ch of text) rows.push(...csv.push(ch));
    rows.push(...csv.end());
    expect(rows).toEqual(csvRows(text));
    expect(rows).toEqual([["a", 'b "q", c', "d"], ["1", "multi\r\nline", "3"], ["x", "", ""], ["last", "row"]]);
  });
});
