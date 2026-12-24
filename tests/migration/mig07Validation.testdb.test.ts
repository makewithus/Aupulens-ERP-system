import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import TransactionLock from "@/models/finance/TransactionLock";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { POST as validateRoute } from "@/app/api/migration/v2/projects/[id]/validate/route";
import { GET as issuesRoute } from "@/app/api/migration/v2/projects/[id]/issues/route";

const TENANT = "mig07-tenant";
const USER = "64b000000000000000000007";
const GOOD_GSTIN = "27AAPFU0939F1ZV";
const BAD_GSTIN = "27AAPFU0939F1ZX";

async function* bytes(b: string) {
  yield Buffer.from(b);
}
const upload = (projectId: unknown, name: string, body: string, entityType: string | null = null) =>
  addProjectFile({ tenantId: TENANT, projectId: String(projectId), userId: USER, name, entityType, body: bytes(body) });

const line = (ledger: string, debit: boolean, amount: string) =>
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${ledger}</LEDGERNAME><ISDEEMEDPOSITIVE>${debit ? "Yes" : "No"}</ISDEEMEDPOSITIVE><AMOUNT>${debit ? "-" : ""}${amount}</AMOUNT></ALLLEDGERENTRIES.LIST>`;
const voucher = (guid: string, date: string, lines: string[]) =>
  `<TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><DATE>${date}</DATE><GUID>${guid}</GUID><VOUCHERNUMBER>${guid}</VOUCHERNUMBER>${lines.join("")}</VOUCHER></TALLYMESSAGE>`;
function tallyXml(opts: { gstin: string; sales: string; lockedDate: string }) {
  return `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>
<TALLYMESSAGE><LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Shah Traders"><PARENT>Sundry Debtors</PARENT><PARTYGSTIN>${opts.gstin}</PARTYGSTIN><LEDSTATENAME>Maharashtra</LEDSTATENAME></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Sales"><PARENT>Sales Accounts</PARENT></LEDGER></TALLYMESSAGE>
${voucher("v1", "20250415", [line("Shah Traders", true, "1180.00"), line("Sales", false, opts.sales)])}
${voucher("v2", opts.lockedDate, [line("Cash", true, "500.00"), line("Sales", false, "500.00")])}
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}

/** Every collection that is not migration_* (business data), with its document count. */
async function businessCounts() {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections().toArray()).map((c) => c.name).filter((n) => !n.startsWith("migration_") && !n.startsWith("system."));
  return Object.fromEntries(await Promise.all(names.map(async (n) => [n, await db.collection(n).countDocuments()])));
}
const ruleIds = async (projectId: unknown, entityType?: string) =>
  (await MigrationStaging.find({ tenantId: TENANT, projectId, ...(entityType ? { entityType } : {}) }).lean()).flatMap((r) => r.issues.map((i) => i.ruleId)).sort();

describe("MIG-07: validation rules (§65.5)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
  });
  beforeEach(async () => {
    currentSession = { user: { id: USER, role: "admin", tenantId: TENANT } };
    await Promise.all([
      MigrationProject.deleteMany({}),
      MigrationFile.deleteMany({}),
      MigrationStaging.deleteMany({}),
      MigrationMap.deleteMany({}),
      TransactionLock.deleteMany({}),
      FiscalYearClose.collection.deleteMany({}),
    ]);
    await TransactionLock.create({ tenantId: TENANT, module: "all", isLocked: true, lockedUpToDate: new Date("2025-03-31T18:29:59.999Z") });
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
  });

  it("AC-MIG-07a: unbalanced voucher, bad GSTIN checksum, locked-period date and a failed file each block with their rule id; zero business writes", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Tally", sourceSystem: "tally", owner: USER });
    await upload(project._id, "tally.xml", tallyXml({ gstin: BAD_GSTIN, sales: "1000.00", lockedDate: "20250310" }));
    // A truncated export fails mid-file: whatever it staged must not pass validation (Batch 3A partial-file risk).
    await expect(upload(project._id, "broken.xml", "<ENVELOPE><TALLYMESSAGE><LEDGER NAME=\"Bank\"><PARENT>Bank Accounts</PARENT></LEDGER></TALLYMESSAGE><TALLYMESSAGE><VOUCHER")).rejects.toThrow();

    const before = await businessCounts();
    const id = String(project._id);
    const res = await validateRoute(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(await businessCounts()).toEqual(before);

    expect(data.status).toBe("staging");
    expect(data.projectIssues.map((i: { ruleId: string }) => i.ruleId)).toEqual(["MIG-FILE-FAILED"]);
    expect(data.byRule).toMatchObject({ "MIG-FILE-FAILED": 1, "MIG-ACC-UNBALANCED": 1, "MIG-ID-GSTIN": 1, "MIG-ACC-LOCKED": 1 });
    const v1 = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "v1" }).lean();
    expect(v1?.issues.map((i) => [i.ruleId, i.severity])).toEqual([["MIG-ACC-UNBALANCED", "block"]]);
    const v2 = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "v2" }).lean();
    expect(v2?.issues[0]).toMatchObject({ ruleId: "MIG-ACC-LOCKED", severity: "block", fixProposal: { field: "history", value: true } });
    expect(await ruleIds(project._id, "ledger")).toEqual(["MIG-ID-GSTIN"]);

    const issues = await (await issuesRoute(new NextRequest("http://x?ruleId=MIG-ID-GSTIN"), { params: Promise.resolve({ id }) })).json();
    expect(issues.data.rows.map((r: { sourceKey: string }) => r.sourceKey)).toEqual(["Shah Traders"]);
    expect(issues.data.validation.blockers).toBe(data.blockers);
  });

  it("a clean project becomes validated; re-validation is idempotent; a closed fiscal year blocks unless the project loads history", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Clean", sourceSystem: "tally", owner: USER });
    await upload(project._id, "tally.xml", tallyXml({ gstin: GOOD_GSTIN, sales: "1180.00", lockedDate: "20250410" }));
    const first = await validateProject(TENANT, String(project._id), USER);
    expect(first).toMatchObject({ status: "validated", blockers: 0, warnings: 0 });
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "validated", blockers: 0 });

    // A year closed after validation sends the project back to staging.
    await FiscalYearClose.collection.insertOne({ tenantId: TENANT, fiscalYear: "2025-26", status: "closed" });
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "staging", blockers: 2, byRule: { "MIG-ACC-LOCKED": 2 } });
    await MigrationProject.updateOne({ _id: project._id }, { $set: { strategy: "history" } });
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "validated", blockers: 0 });
  });

  it("a failed file stops blocking once it is uploaded again whole, but not while any of its partial rows remain", async () => {
    const whole = tallyXml({ gstin: GOOD_GSTIN, sales: "1180.00", lockedDate: "20250410" });
    const cut = whole.slice(0, whole.indexOf("</REQUESTDATA>"));
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Retry", sourceSystem: "tally", owner: USER });
    await expect(upload(project._id, "tally.xml", cut)).rejects.toThrow();
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "staging", byRule: { "MIG-FILE-FAILED": 1 } });
    await upload(project._id, "tally.xml", whole);
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ status: "validated", blockers: 0 });

    const stale = await MigrationProject.create({ tenantId: TENANT, name: "Stale rows", sourceSystem: "tally", owner: USER });
    await expect(upload(stale._id, "tally.xml", cut)).rejects.toThrow();
    // A long file writes rows in batches before it fails; one the new upload doesn't replace would count twice.
    const failed = await MigrationFile.findOne({ projectId: stale._id }).lean();
    await MigrationStaging.create({ tenantId: TENANT, projectId: stale._id, entityType: "ledger", sourceKey: "Gone", fields: { name: "Gone", openingMinor: 5 }, raw: {}, lineage: { fileId: failed!._id, xpath: "//LEDGER[9]" }, issues: [], status: "staged" });
    await upload(stale._id, "tally.xml", whole);
    expect(await validateProject(TENANT, String(stale._id), USER)).toMatchObject({ status: "staging", byRule: { "MIG-FILE-FAILED": 1 } });
  });

  it("template files: duplicates, references, CSV voucher balance, window, tax, party and stock totals, GSTIN state, PAN", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Sheets", sourceSystem: "excel_csv", owner: USER, window: { from: new Date("2025-04-01"), to: new Date("2026-03-31") } });
    await upload(project._id, "accounts.csv", "Account code,Account name,Account class,Opening balance\n111110,Cash,cash,1000.00\n114100,Stock,inventory,900.00\n111110,Cash again,cash,0\n", "account");
    await upload(project._id, "parties.csv", `Kind,Party code,Party name,GSTIN,State,PAN,Opening balance\ncustomer,C1,Shah,${GOOD_GSTIN},Gujarat,AAPFU0939F,1180.00\nvendor,V1,Mehta,,,BADPAN,(590.00)\n`, "party");
    await upload(project._id, "open.csv", "Kind,Document number,Party code,Document date,Taxable value,Tax rate %,Tax amount,Total,Amount due\ninvoice,INV-1,C1,15/04/2025,1000.00,18,180.00,1180.00,1180.00\nbill,B-1,V1,20/04/2025,500.00,18,50.00,590.00,500.00\ninvoice,INV-2,C9,01/05/2025,,,,10.00,10.00\n", "open_item");
    await upload(project._id, "journal.csv", "Voucher number,Date,Account code,Debit,Credit\nJ1,01/04/2025,111110,100.00,\nJ1,01/04/2025,999999,,90.00\nJ2,15/03/2025,111110,5.00,\nJ2,15/03/2025,111110,,5.00\n", "journal_line");
    await upload(project._id, "stock.csv", "Item code,Warehouse,Quantity,Value\nI1,W1,10,800.00\n", "stock");

    const res = await validateProject(TENANT, String(project._id), USER);
    expect(res.status).toBe("staging");
    expect(await ruleIds(project._id, "account")).toEqual(["MIG-ID-DUP", "MIG-ID-DUP"]);
    expect(await ruleIds(project._id, "party")).toEqual(["MIG-ID-GSTIN-STATE", "MIG-ID-PAN", "MIG-TOT-PARTY"]);
    const v1 = await MigrationStaging.findOne({ projectId: project._id, entityType: "party", "fields.code": "V1" }).lean();
    expect(v1?.issues.find((i) => i.ruleId === "MIG-TOT-PARTY")).toMatchObject({ fixProposal: { field: "openingMinor", value: -50000 } });
    expect(await ruleIds(project._id, "open_item")).toEqual(["MIG-ACC-TAX", "MIG-REF-PARTY"]);
    expect(await ruleIds(project._id, "journal_line")).toEqual(["MIG-ACC-LOCKED", "MIG-ACC-LOCKED", "MIG-ACC-UNBALANCED", "MIG-ACC-UNBALANCED", "MIG-ACC-WINDOW", "MIG-ACC-WINDOW", "MIG-REF-ACCOUNT"]);
    expect(await ruleIds(project._id, "stock")).toEqual(["MIG-REF-ITEM"]);
    expect(res.projectIssues.map((i) => i.ruleId)).toEqual(["MIG-TOT-STOCK"]);
    expect(res.warnings).toBe(1);

    // An account map resolves the unknown ledger on the next run; the run replaces only its own issues.
    await MigrationMap.create({ tenantId: TENANT, projectId: project._id, kind: "account", version: 1, entries: [{ from: "999999", to: "111120" }], createdBy: USER });
    await validateProject(TENANT, String(project._id), USER);
    expect(await ruleIds(project._id, "journal_line")).not.toContain("MIG-REF-ACCOUNT");
  });
});
