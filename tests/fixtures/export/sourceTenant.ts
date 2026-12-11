/** EXP-01/02 source workspace, built through the §65 v2 pipeline: TB, open AR/AP, stock and an asset, plus a later journal. */
import { expect } from "vitest";
import { MigrationProject } from "@/models/admin/MigrationV2";
import Account from "@/models/finance/Account";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { applyOpeningPlan, buildOpeningPlan } from "@/lib/migration/v2/opening";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";

export async function* bytes(b: Buffer | string) {
  yield Buffer.from(b);
}

/** The source workspace: a template migration (cash, capital, sales, stock, plant, a customer and a vendor with open items) plus a later journal. */
export async function sourceTenant(SRC: string, USER: string) {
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

