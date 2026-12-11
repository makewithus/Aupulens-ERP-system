import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import mongoose from "mongoose";
import AdmZip from "adm-zip";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

import dbConnect from "@/lib/db";
import { MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import ExportJob from "@/models/admin/ExportJob";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import ExternalId from "@/models/shared/ExternalId";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { stagedTallyTrialBalance } from "@/lib/migration/v2/tally";
import { createExportJob, downloadExport, downloadToken, runNextExportJob } from "@/lib/export/jobs";
import { tallyLedgerNames, xmlText } from "@/lib/export/exitPacks";
import { trialBalance } from "@/lib/export/tenantData";
import { bytes, sourceTenant } from "@/tests/fixtures/export/sourceTenant";

const SRC = "exp02-src";
const DST = "exp02-tally";
const USER = "64b000000000000000000032";
const ACTOR = { tenantId: SRC, userId: USER, role: "admin" };

async function pack(kind: string) {
  const job = await createExportJob(ACTOR, kind);
  const done = await runNextExportJob();
  expect(done).toMatchObject({ status: "done", kind });
  return new AdmZip((await downloadExport(ACTOR, String(job._id), downloadToken(String(job._id), done!.expiresAt!))).bytes);
}

describe("EXP-02: Tally and QuickBooks exit packs (§65.9)", () => {
  beforeAll(async () => {
    await dbConnect();
    await Promise.all([MigrationProject.init(), MigrationStaging.init(), ExternalId.init(), Account.init(), JournalEntry.init(), ExportJob.init()]);
    await sourceTenant(SRC, USER);
    // Names Tally XML must escape, and two accounts whose names differ only in case.
    await Account.updateMany({ tenantId: SRC, name: "Machinery" }, { $set: { name: `Plant & "machinery" <main>`, accountName: `Plant & "machinery" <main>` } });
    await Account.updateMany({ tenantId: SRC, name: "Sales" }, { $set: { name: "CASH", accountName: "CASH" } }); // Tally names ignore case
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
  });

  it("escapes the five XML entities and drops characters XML 1.0 forbids", () => {
    expect(xmlText(`R&D <"lab"> 'x'\u0004`)).toBe("R&amp;D &lt;&quot;lab&quot;&gt; &apos;x&apos;");
  });

  it("AC-EXP-02a: the Tally pack re-parsed by the MIG-04 adapter gives Aupulens's TB to the paisa", async () => {
    const zip = await pack("tally_pack");
    const masters = zip.getEntry("masters.xml")!.getData();
    const vouchers = zip.getEntry("vouchers.xml")!.getData();
    expect(masters.toString()).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<ENVELOPE>/);
    expect(vouchers.toString()).toContain("<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-");

    const project = await MigrationProject.create({ tenantId: DST, name: "Tally pack", sourceSystem: "tally", owner: USER, cutoverDate: new Date("2026-12-01") });
    for (const [name, body] of [["masters.xml", masters], ["vouchers.xml", vouchers]] as const) {
      expect(await addProjectFile({ tenantId: DST, projectId: String(project._id), userId: USER, name, entityType: null, body: bytes(body) })).toMatchObject({ detectedSource: "tally_xml", stage: { status: "staged" } });
    }
    expect(await MigrationStaging.countDocuments({ tenantId: DST, projectId: project._id, "issues.0": { $exists: true } })).toBe(0);

    const tb = await trialBalance(SRC);
    const names = tallyLedgerNames(tb);
    const expected = new Map(tb.filter((a) => a.closingMinor).map((a) => [names.get(a.id)!, a.closingMinor]));
    expect(expected.size).toBeGreaterThanOrEqual(8);
    expect([...expected.keys()]).toContain(`Plant & "machinery" <main>`);
    expect([...expected.keys()].filter((n) => /^cash \(\d{6}\)$/i.test(n))).toHaveLength(2);
    expect(await stagedTallyTrialBalance(DST, project._id)).toEqual(expected);

    // Masters: one group per class under a predefined Tally group, every ledger, units, godown and stock item.
    const kinds = await MigrationStaging.aggregate([{ $match: { tenantId: DST, projectId: project._id } }, { $group: { _id: "$entityType", n: { $sum: 1 } } }]);
    const count = Object.fromEntries(kinds.map((k) => [k._id, k.n]));
    expect(count).toMatchObject({ ledger: tb.length, godown: 1, stock_item: 1, stock_group: 1, unit: 1, voucher: await JournalEntry.countDocuments({ tenantId: SRC, status: "posted" }) });
    expect(await MigrationStaging.findOne({ tenantId: DST, entityType: "group", "fields.name": "Aupulens Trade receivables" }).lean()).toMatchObject({ fields: { parent: "Sundry Debtors" } });
    const topUp = await MigrationStaging.findOne({ tenantId: DST, entityType: "voucher", "fields.narration": /Owner top-up/ }).lean();
    expect(topUp?.fields).toMatchObject({ date: "2025-11-03", narration: "Owner top-up & <more> (manual)" });
  });

  it("QuickBooks / Xero pack: COA, contacts, open items and balanced journals", async () => {
    const zip = await pack("quickbooks_pack");
    const rows = (f: string) => zip.getEntry(f)!.getData().toString().trim().split("\r\n").slice(1);
    expect(rows("chart_of_accounts.csv")).toHaveLength((await trialBalance(SRC)).length);
    expect(rows("customers.csv").join()).toContain("Shah");
    expect(rows("vendors.csv").join()).toContain("Mehta");
    expect(rows("open_invoices.csv")).toEqual(["INV-1,Shah,09/15/2025,10/15/2025,Opening balance,Amount due on INV-1,1,1180.00,1180.00"]);
    expect(rows("open_bills.csv")).toHaveLength(1);
    const qbo = rows("journals_quickbooks.csv").map((r) => r.split(","));
    const paise = (v: string) => (v ? Math.round(Number(v) * 100) : 0);
    expect(qbo.reduce((t, r) => t + paise(r[3]) - paise(r[4]), 0)).toBe(0);
    const xero = rows("manual_journals_xero.csv").map((r) => paise(r.split(",").pop()!));
    expect(xero.reduce((t, v) => t + v, 0)).toBe(0);
  });
});
