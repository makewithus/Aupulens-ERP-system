import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { mapHeader, TEMPLATES } from "@/lib/migration/v2/templates";
import { POST as uploadFile } from "@/app/api/migration/v2/projects/[id]/files/route";
import { POST as profile } from "@/app/api/migration/v2/projects/[id]/profile/route";
import { PUT as putMap } from "@/app/api/migration/v2/projects/[id]/maps/[kind]/route";
import { GET as getTemplate } from "@/app/api/migration/v2/templates/[entityType]/route";

const TENANT = "mig06-tenant";
const USER = "64b000000000000000000006";

const newProject = (name: string) => MigrationProject.create({ tenantId: TENANT, name, sourceSystem: "excel_csv", owner: USER });
async function* bytes(b: string | Buffer) {
  yield Buffer.isBuffer(b) ? b : Buffer.from(b);
}
const upload = (projectId: unknown, name: string, entityType: string, body: string | Buffer, dateFormat?: string) =>
  addProjectFile({ tenantId: TENANT, projectId: String(projectId), userId: USER, name, entityType, dateFormat, body: bytes(body) });
const rows = (projectId: unknown) => MigrationStaging.find({ tenantId: TENANT, projectId }).sort({ "lineage.row": 1 }).lean();

const CUSTOM = [
  { entityType: "party", header: "Cust Name", key: "name" },
  { entityType: "party", header: "Ref", key: "code" },
  { entityType: "party", header: "Party Type", key: "kind" },
  { entityType: "party", header: "GST No.", key: "gstin" },
  { entityType: "party", header: "Opening Bal", key: "openingMinor" },
];

describe("MIG-06: Excel and CSV templates (§65.4)", () => {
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

  it("AC-MIG-06a: a saved template maps columns in any order with no user action (CSV and XLSX)", async () => {
    const first = await newProject("First client");
    await MigrationMap.create({ tenantId: TENANT, projectId: first._id, kind: "column", version: 1, template: true, entries: CUSTOM, createdBy: USER });

    const second = await newProject("Second client");
    const file = await upload(second._id, "parties.csv", "party", 'Opening Bal,GST No.,Party Type,Cust Name,Ref\n"1,18,000.00 Dr",27AAPFU0939F1ZV,Customer,"Shah & Sons",C1\n(2500.50),,vendor,Mehta Traders,V1\n');
    expect(file.stage).toMatchObject({ status: "staged", rows: 2, withIssues: 0 });
    expect(file.stage.columns?.every((c) => c.via === "saved")).toBe(true);
    const [a, b] = await rows(second._id);
    expect(a.fields).toEqual({ openingMinor: 11800000, gstin: "27AAPFU0939F1ZV", kind: "customer", name: "Shah & Sons", code: "C1" });
    expect(b.fields).toEqual({ openingMinor: -250050, kind: "vendor", name: "Mehta Traders", code: "V1" });

    // Same template, another column order, as .xlsx (typed number and date cells).
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Parties");
    ws.addRow(["Ref", "Party Type", "Opening Bal", "Cust Name"]);
    ws.addRow(["C9", "customer", 1234.5, "Iyer Exports"]);
    const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
    const xf = await upload(second._id, "parties.xlsx", "party", xlsx);
    expect(xf.detectedSource).toBe("xlsx");
    expect(xf.stage).toMatchObject({ status: "staged", rows: 1, withIssues: 0 });
    const x = await MigrationStaging.findOne({ tenantId: TENANT, "lineage.fileId": xf._id }).lean();
    expect(x?.fields).toEqual({ code: "C9", kind: "customer", openingMinor: 123450, name: "Iyer Exports" });
  });

  it("maps template labels in any order without a saved map; declared date format; shape issues carry rule ids", async () => {
    const p = await newProject("Open items");
    const csv = "Amount due,Total,Document date,Party code,Document number,Kind\n500.00,1180.00,04/30/2025,C1,INV-1,invoice\n1,1,31/04/2025,C1,INV-2,invoice\n";
    const f = await upload(p._id, "open.csv", "open_item", csv, "MM/DD/YYYY");
    expect(f.dateFormat).toBe("MM/DD/YYYY");
    expect(f.stage.columns?.every((c) => c.via === "header")).toBe(true);
    const [ok, bad] = await rows(p._id);
    expect(ok.fields).toMatchObject({ residualMinor: 50000, totalMinor: 118000, date: "2025-04-30", party: "C1", number: "INV-1", kind: "invoice" });
    expect(ok.issues).toEqual([]);
    expect(bad.issues.map((i) => [i.ruleId, i.severity, i.path])).toEqual([["MIG-SHAPE-DATE", "block", "date"]]);

    const missing = await upload(p._id, "items.csv", "item", "Item name\nBolt\n");
    const [row] = await MigrationStaging.find({ "lineage.fileId": missing._id }).lean();
    expect(row.issues.map((i) => i.ruleId)).toEqual(["MIG-SHAPE-REQUIRED"]);
    await expect(upload(p._id, "x.csv", "item", "a\n1\n", "DD-MM-YY")).rejects.toMatchObject({ code: "BAD_DATE_FORMAT" });

    // A typed Excel date cell is a calendar day, whatever the declared format or the server's time zone.
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Open");
    ws.addRow(["Kind", "Document number", "Party code", "Document date", "Total", "Amount due"]);
    ws.addRow(["bill", "B-7", "V1", new Date(Date.UTC(2025, 2, 31)), 590, 590]);
    const xf = await upload(p._id, "open.xlsx", "open_item", Buffer.from(await wb.xlsx.writeBuffer()), "MM/DD/YYYY");
    const [x] = await MigrationStaging.find({ "lineage.fileId": xf._id }).lean();
    expect(x.fields).toEqual({ kind: "bill", number: "B-7", party: "V1", date: "2025-03-31", totalMinor: 59000, residualMinor: 59000 });
  });

  it("profile re-applies a column map saved after upload and reports unmapped and missing columns", async () => {
    const p = await newProject("Profile");
    const id = String(p._id);
    const up = await uploadFile(new NextRequest(`http://x/api/migration/v2/projects/${id}/files?name=p.csv&entityType=party`, { method: "POST", body: "Client,Party code,Kind\nShah,C1,customer\n" }), { params: Promise.resolve({ id }) });
    expect(up.status).toBe(201);
    const before = await (await profile(new NextRequest("http://x", { method: "POST" }), { params: Promise.resolve({ id }) })).json();
    expect(before.data.files[0]).toMatchObject({ unmappedHeaders: ["Client"], missingRequired: ["name"], rows: 1, withIssues: 1 });

    const mapParams = { params: Promise.resolve({ id, kind: "column" }) };
    const bad = await putMap(new NextRequest("http://x", { method: "PUT", body: JSON.stringify({ entries: [{ entityType: "party", header: "Client", key: "nope" }] }) }), mapParams);
    expect(bad.status).toBe(400);
    const saved = await putMap(new NextRequest("http://x", { method: "PUT", body: JSON.stringify({ entries: [{ entityType: "party", header: "Client", key: "name" }], template: true }) }), mapParams);
    expect(saved.status).toBe(201);

    const after = await (await profile(new NextRequest("http://x", { method: "POST" }), { params: Promise.resolve({ id }) })).json();
    expect(after.data.files[0]).toMatchObject({ unmappedHeaders: [], missingRequired: [], rows: 1, withIssues: 0 });
    expect(after.data.files[0].sample[0].fields).toEqual({ name: "Shah", code: "C1", kind: "customer" });
  });

  it("serves each template as CSV and XLSX; mapHeader takes one header per key", async () => {
    const csv = await getTemplate(new NextRequest("http://x?format=csv"), { params: Promise.resolve({ entityType: "journal_line" }) });
    expect(csv.status).toBe(200);
    expect((await csv.text()).trim()).toBe(TEMPLATES.journal_line.columns.map((c) => c.label).join(","));
    const xlsx = await getTemplate(new NextRequest("http://x"), { params: Promise.resolve({ entityType: "party" }) });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await xlsx.arrayBuffer());
    expect(wb.worksheets.map((w) => w.name)).toEqual(["party", "Notes"]);
    expect((await getTemplate(new NextRequest("http://x"), { params: Promise.resolve({ entityType: "constructor" }) })).status).toBe(404);
    expect(mapHeader("item", ["SKU", "Item code", "Name"]).map((m) => m.key)).toEqual(["code", null, "name"]);
  });
});
