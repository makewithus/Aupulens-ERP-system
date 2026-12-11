import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let currentSession: unknown = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import Customer from "@/models/sales/Customer";
import Account from "@/models/finance/Account";
import BankStatement from "@/models/finance/BankStatement";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { validateProject } from "@/lib/migration/v2/validation";
import { applyOpeningPlan, buildOpeningPlan } from "@/lib/migration/v2/opening";
import { applyStartingChart, resolveInStartingChart } from "@/lib/accounting/startingChart";
import { POST as crmImport } from "@/app/api/crm/import/route";
import { POST as salesImport } from "@/app/api/sales/customers/import/execute/route";
import { POST as coaJsonImport } from "@/app/api/finance/accounting/accounts/import/route";
import { POST as bankImport } from "@/app/api/finance/bank/import/route";

const USER = "64b000000000000000000013";
const CSV = [
  "Kind,Party code,Party name,GSTIN,PAN,State,Email,Phone,Billing city",
  "customer,C1,Shah Traders,27AAPFU0939F1ZV,AAPFU0939F,Maharashtra,Accounts@Shah.test,022-1234,Mumbai",
  "customer,C2,Mehta & Co,,,,,9876543210,",
].join("\n") + "\n";

const signIn = (tenantId: string) => (currentSession = { user: { id: USER, tenantId, role: "admin" } });
const fileForm = (fields: Record<string, string>, csv = CSV) => {
  const fd = new FormData();
  fd.set("file", new File([csv], "customers.csv", { type: "text/csv" }));
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return new Request("http://x/", { method: "POST", body: fd }) as never;
};
const json = (body: unknown) => new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as never;
/** The party record without what differs by origin: ids, tenant, timestamps, the source key. */
const record = async (tenantId: string) =>
  (await Customer.find({ tenantId }).sort({ "header.name": 1 }).lean<Record<string, unknown>[]>()).map(({ _id, tenantId: _t, createdAt, updatedAt, __v, customFields, ...rest }) => rest);

async function* bytes(b: string) {
  yield Buffer.from(b);
}

describe("MIG-13: old import paths run the v2 pipeline (§65.8)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
  });
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), MigrationMap.init()]);
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
  });

  it("AC-MIG-13a: the same customer file gives the same party from CRM, Sales and /migration/v2; a re-import adds nothing", async () => {
    signIn("t-crm");
    const crm = await crmImport(fileForm({ entityType: "Customer" }));
    expect(crm.status).toBe(201);
    expect(await crm.json()).toMatchObject({ success: true, insertedCount: 2 });
    const again = await (await crmImport(fileForm({ entityType: "Customer" }))).json();
    expect(again).toMatchObject({ insertedCount: 0, duplicatesRemoved: 2 });
    expect(await Customer.countDocuments({ tenantId: "t-crm" })).toBe(2);

    signIn("t-sales");
    const mapping = { displayName: "Party name", gstin: "GSTIN", pan: "PAN", billingState: "State", email: "Email", phone: "Phone", billingCity: "Billing city" };
    expect(await (await salesImport(fileForm({ mapping: JSON.stringify(mapping) }))).json()).toMatchObject({ imported: 2, errors: [] });

    const project = await MigrationProject.create({ tenantId: "t-mig", name: "Parties", sourceSystem: "excel_csv", owner: USER, cutoverDate: new Date("2025-10-01") });
    await applyStartingChart({ tenantId: "t-mig", createdBy: USER, rows: resolveInStartingChart().rows });
    await addProjectFile({ tenantId: "t-mig", projectId: String(project._id), userId: USER, name: "customers.csv", entityType: "party", body: bytes(CSV) });
    expect(await validateProject("t-mig", String(project._id), USER)).toMatchObject({ blockers: 0 });
    await applyOpeningPlan(await buildOpeningPlan("t-mig", String(project._id)), USER);

    const viaCrm = await record("t-crm");
    expect(viaCrm[0]).toMatchObject({ header: { name: "Mehta & Co" }, contact_details: { phone: "9876543210" } });
    expect(viaCrm[1]).toMatchObject({ gstin: "27AAPFU0939F1ZV", pan: "AAPFU0939F", contact_details: { email: "accounts@shah.test" }, address_tab: { city: "Mumbai", state_name: "Maharashtra" } });
    expect(await record("t-sales")).toEqual(viaCrm);
    expect(await record("t-mig")).toEqual(viaCrm);
  });

  it("a bad GSTIN or an opening balance blocks its row with the v2 rule id; strict CRM writes nothing", async () => {
    signIn("t-bad");
    const csv = "Party name,GSTIN,Opening balance\nGood,,\nBad Gst,27AAPFU0939F1ZZ,\nOwes,,500.00\n";
    const strict = await crmImport(fileForm({ entityType: "Customer", strict: "true" }, csv));
    expect(await strict.json()).toMatchObject({ insertedCount: 0, errors: [{ row: 3 }, { row: 4 }] });
    expect(await Customer.countDocuments({ tenantId: "t-bad" })).toBe(0);
    const loose = await (await crmImport(fileForm({ entityType: "Customer" }, csv))).json();
    expect(loose).toMatchObject({ insertedCount: 1 });
    expect(loose.errors.map((e: { reasons: string[] }) => e.reasons.join(" "))).toEqual([expect.stringContaining("GSTIN"), expect.stringContaining("migration project")]);
  });

  it("COA import needs an Aupulens account class (no AccountType path) and gives codes in the class block", async () => {
    signIn("t-coa");
    const res = await coaJsonImport(json({
      mapping: { accountName: "Name", accountCode: "Code", accountType: "Type" },
      data: [
        { Name: "Petty cash", Code: "", Type: "cash" },
        { Name: "Old type", Code: "", Type: "Current Assets" },
        { Name: "Wrong block", Code: "400001", Type: "cash" },
      ],
    }));
    const body = await res.json();
    expect(body, JSON.stringify(body)).toMatchObject({ imported: 1, skipped: 0 });
    expect(body.errors).toEqual([expect.stringContaining("not an Aupulens account class"), expect.stringContaining("must start with")]);
    const acc = await Account.findOne({ tenantId: "t-coa", name: "Petty cash" }).lean<{ code: string; accountClass: string; accountType?: unknown }>();
    expect(acc).toMatchObject({ accountClass: "cash", classSource: "explicit" });
    expect(acc!.code).toMatch(/^\d{6}$/);
    expect(acc!.accountType).toBeUndefined();
  });

  it("an unbalanced bank statement is refused with 422 and nothing is saved; a balanced one saves", async () => {
    signIn("t-bank");
    const journalId = new mongoose.Types.ObjectId().toString();
    const statement = (closing: number) => ({
      header: { name: "Oct", journalId, date: "2025-10-31", balance_start: 1000, balance_end_real: closing },
      lineIds: [{ date: "2025-10-02", payment_ref: "NEFT 1", amount: 250.5 }, { date: "2025-10-05", payment_ref: "CHQ 2", amount: -100 }],
    });
    const bad = await bankImport(json(statement(1200)) as never);
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ code: "STATEMENT_UNBALANCED" });
    expect(await BankStatement.countDocuments({ tenantId: "t-bank" })).toBe(0);
    const good = await bankImport(json(statement(1150.5)) as never);
    expect(good.status).toBe(200);
    expect(await BankStatement.countDocuments({ tenantId: "t-bank" })).toBe(1);
  });
});
