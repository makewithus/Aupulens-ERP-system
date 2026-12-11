import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import JournalEntry from "@/models/finance/JournalEntry";
import Asset from "@/models/finance/Asset";
import Stock from "@/models/inventory/Stock";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { applyOpeningPlan, buildOpeningPlan, openingBlockers } from "@/lib/migration/v2/opening";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";

const TENANT = "mig08-tenant";
const USER = "64b000000000000000000008";

async function* bytes(b: string) {
  yield Buffer.from(b);
}
const upload = (projectId: unknown, name: string, body: string, entityType: string | null = null) =>
  addProjectFile({ tenantId: TENANT, projectId: String(projectId), userId: USER, name, entityType, body: bytes(body) });

/** A balanced template migration: cash, capital, sales, stock, plant, one customer and one vendor with open items. */
async function sheets(projectId: unknown, opts: { customerOpening?: string; extraAccount?: string; capital?: string } = {}) {
  await upload(projectId, "accounts.csv", [
    "Account code,Account name,Account class,Opening balance",
    "1001,Cash,cash,5000.00",
    `3001,Capital,share_capital,${opts.capital ?? "(13390.00)"}`,
    "4001,Sales,revenue,(1000.00)",
    "1401,Stock,inventory,800.00",
    "1501,Machinery,ppe,10000.00",
    "1502,Machinery acc dep,accumulated_depreciation,(2000.00)",
    ...(opts.extraAccount ? [opts.extraAccount] : []),
  ].join("\n") + "\n", "account");
  await upload(projectId, "parties.csv", `Kind,Party code,Party name,GSTIN,Opening balance\ncustomer,C1,Shah,27AAPFU0939F1ZV,${opts.customerOpening ?? "1180.00"}\nvendor,V1,Mehta,,(590.00)\n`, "party");
  await upload(projectId, "open.csv", "Kind,Document number,Party code,Document date,Due date,Taxable value,Tax rate %,Tax amount,Total,Amount due\ninvoice,INV-1,C1,15/09/2025,15/10/2025,1000.00,18,180.00,1180.00,1180.00\nbill,B-1,V1,20/09/2025,,500.00,18,90.00,590.00,590.00\n", "open_item");
  await upload(projectId, "items.csv", "Item code,Item name,GST rate %\nI1,Bolt,18\n", "item");
  await upload(projectId, "stock.csv", "Item code,Warehouse,Quantity,Value\nI1,Main,10,800.00\n", "stock");
  await upload(projectId, "assets.csv", "Asset code,Asset name,Cost,Accumulated depreciation,Put to use,Useful life (years),Asset account code,Accumulated depreciation account code\nA1,Lathe,10000.00,2000.00,01/04/2022,10,1501,1502\n", "asset");
}

describe("MIG-08: opening balances and open items (§65.3)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
  });
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
    await applyStartingChart({ tenantId: TENANT, createdBy: USER, rows: resolveInStartingChart().rows });
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
  });

  it("AC-MIG-08a: one opening journal; open AR items tie to the AR control; stock and assets load; nothing blocks", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Sheets", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
    await sheets(project._id);
    expect(await validateProject(TENANT, String(project._id), USER)).toMatchObject({ blockers: 0 });

    const plan = await buildOpeningPlan(TENANT, String(project._id));
    expect(plan.sources.every((s) => s.postedCode === s.mappedCode && s.reason === null)).toBe(true);
    const result = await applyOpeningPlan(plan, USER);
    expect(result).toMatchObject({ differenceMinor: 0, suspenseMinor: 0, created: { customer: 1, vendor: 1, invoice: 1, bill: 1, product: 1, stock: 1, warehouse: 1, asset: 1 } });
    expect(await JournalEntry.countDocuments({ tenantId: TENANT, origin: "opening_balance", "header.journalType": "opening" })).toBe(1);
    expect(await SalesInvoice.findOne({ tenantId: TENANT, number: "INV-1" }).lean()).toMatchObject({ totalAmount: 1180, status: "saved", payments: [] });
    expect(await Stock.findOne({ tenantId: TENANT }).lean()).toMatchObject({ quantity: 10, warehouse: "Main" });
    expect(await Asset.findOne({ tenantId: TENANT }).lean()).toMatchObject({ originalValue: 10000, openingAccumulatedDepreciation: 2000 });

    const check = await openingBlockers(TENANT, plan.suspenseCode);
    expect(check).toMatchObject({ blockers: [], suspenseMinor: 0, arOpenMinor: 118000, arControlMinor: 118000, apOpenMinor: 59000, apControlMinor: 59000 });
  });

  it("AC-MIG-08a: a non-zero Migration suspense and AR open items short of the control both block", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Gaps", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
    // An account with no class lands in suspense; the customer owes 200 more than its open invoices.
    await sheets(project._id, { extraAccount: "9001,Mystery,,100.00", customerOpening: "1380.00", capital: "(13690.00)" });
    const plan = await buildOpeningPlan(TENANT, String(project._id));
    expect(plan.sources.find((s) => s.key === "9001")).toMatchObject({ postedCode: plan.suspenseCode, reason: "UNMAPPED" });
    await applyOpeningPlan(plan, USER);
    const check = await openingBlockers(TENANT, plan.suspenseCode);
    expect(check.blockers.map((b) => [b.code, b.differenceMinor])).toEqual([["SUSPENSE_NOT_ZERO", 10000], ["AR_NOT_TIED", 20000]]);
  });

  it("validation (D27): Tally bill-wise and stock-in-hand totals, and tax rates of the country pack", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "Tally", sourceSystem: "tally", owner: USER, cutoverDate: new Date("2025-04-01") });
    await upload(project._id, "tally.xml", `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>
<TALLYMESSAGE><LEDGER NAME="Shah"><PARENT>Sundry Debtors</PARENT><ISBILLWISEON>Yes</ISBILLWISEON><OPENINGBALANCE>-1180.00</OPENINGBALANCE><BILLALLOCATIONS.LIST><NAME>INV-1</NAME><BILLDATE>20250301</BILLDATE><OPENINGBALANCE>-1000.00</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Closing Stock"><PARENT>Stock-in-Hand</PARENT><OPENINGBALANCE>-700.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><STOCKITEM NAME="Bolt"><BASEUNITS>Nos</BASEUNITS><OPENINGBALANCE>10 Nos</OPENINGBALANCE><OPENINGVALUE>-800.00</OPENINGVALUE></STOCKITEM></TALLYMESSAGE>
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`);
    await upload(project._id, "open.csv", "Kind,Document number,Party code,Document date,Taxable value,Tax rate %,Tax amount,Total,Amount due\ninvoice,INV-9,Shah,15/04/2025,100.00,17,17.00,117.00,117.00\n", "open_item");
    const res = await validateProject(TENANT, String(project._id), USER);
    const shah = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "Shah" }).lean();
    expect(shah?.fields.bills).toEqual([{ name: "INV-1", date: "2025-03-01", dueDate: null, amountMinor: 100000 }]);
    expect(shah?.issues.map((i) => i.ruleId)).toEqual(["MIG-TOT-PARTY"]);
    expect(res.projectIssues.map((i) => i.ruleId)).toContain("MIG-TOT-STOCK");
    const inv = await MigrationStaging.findOne({ projectId: project._id, entityType: "open_item" }).lean();
    expect(inv?.issues.map((i) => i.ruleId)).toEqual(["MIG-REF-TAX"]);
  });
});
