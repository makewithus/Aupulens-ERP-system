import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import mongoose from "mongoose";
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationProject } from "@/models/admin/MigrationV2";
import ExportJob from "@/models/admin/ExportJob";
import ActivityLog from "@/models/admin/ActivityLog";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import ExternalId from "@/models/shared/ExternalId";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { applyOpeningPlan, buildOpeningPlan, openingBlockers } from "@/lib/migration/v2/opening";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createExportJob, downloadToken, runNextExportJob, verifyDownloadToken } from "@/lib/export/jobs";
import { openItems, stockPositions, trialBalance } from "@/lib/export/tenantData";
import { POST as createRoute, GET as listRoute } from "@/app/api/export/v1/jobs/route";
import { GET as downloadRoute } from "@/app/api/export/v1/jobs/[id]/download/route";

const SRC = "exp01-src";
const DST = "exp01-dst";
const USER = "64b000000000000000000031";
async function* bytes(b: Buffer | string) {
  yield Buffer.from(b);
}

/** The source workspace: a template migration (cash, capital, sales, stock, plant, a customer and a vendor with open items) plus a later journal. */
async function sourceTenant() {
  await applyStartingChart({ tenantId: SRC, createdBy: USER, rows: resolveInStartingChart().rows });
  const project = await MigrationProject.create({ tenantId: SRC, name: "Sheets", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
  const up = (name: string, body: string, entityType: string) => addProjectFile({ tenantId: SRC, projectId: String(project._id), userId: USER, name, entityType, body: bytes(body) });
  await up("accounts.csv", "Account code,Account name,Account class,Opening balance\n1001,Cash,cash,5000.00\n3001,Capital,share_capital,(13390.00)\n4001,Sales,revenue,(1000.00)\n1401,Stock,inventory,800.00\n1501,Machinery,ppe,10000.00\n1502,Machinery acc dep,accumulated_depreciation,(2000.00)\n", "account");
  await up("parties.csv", "Kind,Party code,Party name,GSTIN,Opening balance\ncustomer,C1,Shah,27AAPFU0939F1ZV,1180.00\nvendor,V1,Mehta,,(590.00)\n", "party");
  await up("open.csv", "Kind,Document number,Party code,Document date,Due date,Taxable value,Tax rate %,Tax amount,Total,Amount due\ninvoice,INV-1,C1,15/09/2025,15/10/2025,1000.00,18,180.00,1180.00,1180.00\nbill,B-1,V1,20/09/2025,,500.00,18,90.00,590.00,590.00\n", "open_item");
  await up("items.csv", "Item code,Item name,GST rate %\nI1,Bolt,18\n", "item");
  await up("stock.csv", "Item code,Warehouse,Quantity,Value\nI1,Main,10,800.00\n", "stock");
  await up("assets.csv", "Asset code,Asset name,Cost,Accumulated depreciation,Put to use,Useful life (years),Asset account code,Accumulated depreciation account code\nA1,Lathe,10000.00,2000.00,01/04/2022,10,1501,1502\n", "asset");
  expect(await validateProject(SRC, String(project._id), USER)).toMatchObject({ blockers: 0 });
  await applyOpeningPlan(await buildOpeningPlan(SRC, String(project._id)), USER);
  const [cash, capital] = await Promise.all(["Cash", "Capital"].map((name) => Account.findOne({ tenantId: SRC, name }).select("_id").lean()));
  await runFinancialTransaction((tx) =>
    createPostedJournalEntry({ tenantId: SRC, voucherType: "journal", origin: "manual", header: { date: new Date("2025-11-03T10:00:00+05:30"), journalType: "general", ref: "Owner top-up & <more>" }, lineIds: [{ accountId: cash!._id, debit: 123.45, credit: 0 }, { accountId: capital!._id, debit: 0, credit: 123.45 }], createdBy: USER }, tx),
  );
}

const nonZeroTb = async (tenantId: string) => Object.fromEntries((await trialBalance(tenantId)).filter((a) => a.closingMinor).map((a) => [a.code, a.closingMinor]));
const openView = async (tenantId: string) => (await openItems(tenantId)).map(({ partyKey: _k, ...o }) => o);

describe("EXP-01: export service and full tenant round trip (§65.9)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), ExternalId.init(), Account.init(), JournalEntry.init(), ExportJob.init()]);
    await sourceTenant();
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
  });

  it("AC-EXP-01a: full export → §65 v2 import into an empty tenant gives the same TB, open items and stock", async () => {
    // Only the owner (or master-admin) may take the whole workspace out; exports are admin-only.
    await expect(createExportJob({ tenantId: SRC, userId: USER, role: "admin" }, "full_tenant")).rejects.toMatchObject({ code: "OWNER_ONLY", status: 403 });
    currentSession = { user: { id: USER, role: "accountant", tenantId: SRC } };
    expect((await createRoute(new Request("http://x", { method: "POST", body: JSON.stringify({ kind: "accounting_pack" }) }) as never)).status).toBe(403);

    currentSession = { user: { id: USER, role: "master-admin", tenantId: SRC } };
    const queued = await createRoute(new Request("http://x", { method: "POST", body: JSON.stringify({ kind: "full_tenant" }) }) as never);
    expect(queued.status).toBe(202);
    const { data: q } = await queued.json();
    expect(q).toMatchObject({ kind: "full_tenant", status: "queued", downloadUrl: null });
    const done = await runNextExportJob();
    expect(done).toMatchObject({ status: "done", storage: "gridfs" });
    expect(done!.expiresAt!.getTime() - done!.finishedAt!.getTime()).toBe(24 * 3600_000);

    // The payload is stored encrypted: the stored bytes are not a ZIP.
    const stored = await mongoose.connection.db!.collection("export_blobs.chunks").findOne({});
    expect(Buffer.from(stored!.data.buffer).subarray(0, 2).toString()).not.toBe("PK");

    const listed = (await (await listRoute()).json()).data.find((j: { id: string }) => j.id === q.id);
    const url = new URL(listed.downloadUrl, "http://x");
    expect((await downloadRoute(Object.assign(new Request(`http://x/api/export/v1/jobs/${q.id}/download?token=bad`), { nextUrl: new URL(`http://x?token=bad`) }) as never, { params: Promise.resolve({ id: q.id }) })).status).toBe(403);
    const res = await downloadRoute(Object.assign(new Request(url), { nextUrl: url }) as never, { params: Promise.resolve({ id: q.id }) });
    expect(res.status).toBe(200);
    const zipBytes = Buffer.from(await res.arrayBuffer());
    expect(await ActivityLog.countDocuments({ tenantId: SRC, activity: { $in: ["export_requested", "export_downloaded"] } })).toBe(2);

    // Manifest: schema version, counts and SHA-256 of every file; secrets never leave.
    const zip = new AdmZip(zipBytes);
    const manifest = JSON.parse(zip.getEntry("manifest.json")!.getData().toString());
    expect(manifest).toMatchObject({ format: "aupulens.full_tenant", schemaVersion: 1, tenantId: SRC });
    for (const f of manifest.files) expect(crypto.createHash("sha256").update(zip.getEntry(f.path)!.getData()).digest("hex")).toBe(f.sha256);
    const accountsFile = zip.getEntry("collections/accounts.jsonl")!.getData().toString().trim().split("\n");
    expect(accountsFile).toHaveLength(await Account.countDocuments({ tenantId: SRC }));
    expect(manifest.collections.find((c: { name: string }) => c.name === "accounts")).toMatchObject({ records: accountsFile.length, schema: "schemas/accounts.schema.json" });
    expect(zip.getEntries().some((e) => e.entryName.includes("export_jobs"))).toBe(false);

    // Import into an empty workspace through §65 v2, as any other source.
    await applyStartingChart({ tenantId: DST, createdBy: USER, rows: resolveInStartingChart().rows });
    const project = await MigrationProject.create({ tenantId: DST, name: "From export", sourceSystem: "aupulens", owner: USER, cutoverDate: new Date("2026-12-01") });
    const file = await addProjectFile({ tenantId: DST, projectId: String(project._id), userId: USER, name: "export.zip", entityType: null, body: bytes(zipBytes) });
    expect(file).toMatchObject({ detectedSource: "aupulens_export", stage: { status: "staged" } });
    expect(await validateProject(DST, String(project._id), USER)).toMatchObject({ blockers: 0 });
    const plan = await buildOpeningPlan(DST, String(project._id));
    await applyOpeningPlan(plan, USER);
    expect((await openingBlockers(DST, plan.suspenseCode)).blockers).toEqual([]);

    const srcTb = await nonZeroTb(SRC);
    expect(Object.keys(srcTb).length).toBeGreaterThanOrEqual(8);
    expect(await nonZeroTb(DST)).toEqual(srcTb);
    expect(await openView(DST)).toEqual(await openView(SRC));
    expect((await openView(SRC)).map((o) => o.residualMinor)).toEqual([59000, 118000]);
    expect(await stockPositions(DST)).toEqual(await stockPositions(SRC));
    expect(await stockPositions(SRC)).toEqual([{ item: "I1", itemName: "Bolt", warehouse: "Main", qty: 10, valueMinor: 80000 }]);

    // A tampered export is refused before anything is staged.
    const bad = new AdmZip(zipBytes);
    bad.updateFile("portable/opening.jsonl", Buffer.from('{"entityType":"account","sourceKey":"x","fields":{}}\n'));
    await expect(addProjectFile({ tenantId: DST, projectId: String(project._id), userId: USER, name: "bad.zip", entityType: null, body: bytes(bad.toBuffer()) })).rejects.toMatchObject({ code: "EXPORT_CORRUPT" });
  });

  it("accounting pack: CSV and XLSX with rupees (2 decimals) and paise; the TB balances; links expire", async () => {
    const job = await createExportJob({ tenantId: SRC, userId: USER, role: "admin" }, "accounting_pack");
    const done = await runNextExportJob();
    expect(done).toMatchObject({ status: "done" });
    expect(String(done!._id)).toBe(String(job._id));
    const { downloadExport } = await import("@/lib/export/jobs");
    const { bytes: b } = await downloadExport({ tenantId: SRC, userId: USER, role: "admin" }, String(job._id), downloadToken(String(job._id), done!.expiresAt!));
    const zip = new AdmZip(b);
    for (const f of ["coa", "trial_balance", "journals", "gl_detail", "open_ar", "open_ap", "fixed_assets", "period_states"]) expect(zip.getEntry(`${f}.csv`)).toBeTruthy();
    const tbRows = zip.getEntry("trial_balance.csv")!.getData().toString().trim().split("\r\n").slice(1).map((l) => l.split(","));
    expect(tbRows.reduce((t, r) => t + Number(r[4]) - Number(r[6]), 0)).toBe(0);
    const cash = tbRows.find((r) => r[1] === "Cash")!;
    expect([cash[3], cash[4]]).toEqual(["5123.45", "512345"]);
    expect(zip.getEntry("open_ar.csv")!.getData().toString()).toContain("Shah");
    expect(zip.getEntry("fixed_assets.csv")!.getData().toString()).toContain("Lathe");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(zip.getEntry("accounting_pack.xlsx")!.getData() as never);
    expect(wb.worksheets.map((w) => w.name)).toContain("gl_detail");

    // Another tenant's session cannot use the link; an expired or forged token is refused.
    await expect(downloadExport({ tenantId: DST, userId: USER }, String(job._id), downloadToken(String(job._id), done!.expiresAt!))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(verifyDownloadToken(String(job._id), downloadToken(String(job._id), new Date(Date.now() - 1)))).toBe(false);
    expect(verifyDownloadToken(String(job._id), downloadToken(String(new mongoose.Types.ObjectId()), done!.expiresAt!))).toBe(false);
  });
});
