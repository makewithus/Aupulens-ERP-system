import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let currentSession: { user: { id: string; role: string; tenantId: string } } | null = null;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => currentSession) }));
vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
vi.mock("@/auth.config", () => ({ authConfig: {} }));

import dbConnect from "@/lib/db";
import { MigrationFile, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import { addProjectFile } from "@/lib/migration/v2/staging";
import { stagedTallyTrialBalance, tallyRecords } from "@/lib/migration/v2/tally";
import { parseMoney } from "@/lib/parse/money";
import { SaxParser, XmlParseError } from "@/lib/parse/xmlSax";
import { POST as uploadFile } from "@/app/api/migration/v2/projects/[id]/files/route";
import { buildVouchers, buildXml, LEDGERS, tallyTrialBalance } from "../fixtures/migration/gtMigTally";

const TENANT = "mig04-tenant";
const USER = "64b000000000000000000004";

async function* chunks(buf: Buffer, size: number) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

const utf16le = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
const utf16be = (s: string) => {
  const le = Buffer.from(s, "utf16le");
  for (let i = 0; i < le.length; i += 2) [le[i], le[i + 1]] = [le[i + 1], le[i]];
  return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
};

async function stage(name: string, bytes: Buffer, chunkSize = 64 * 1024) {
  const project = await MigrationProject.create({ tenantId: TENANT, name, sourceSystem: "tally", owner: USER });
  const file = await addProjectFile({ tenantId: TENANT, projectId: String(project._id), userId: USER, name: "DayBook.xml", entityType: null, body: chunks(bytes, chunkSize) });
  return { project, file };
}

async function snapshot(projectId: mongoose.Types.ObjectId) {
  const docs = await MigrationStaging.find({ tenantId: TENANT, projectId }).sort({ entityType: 1, sourceKey: 1 }).lean();
  return docs.map((d) => ({ entityType: d.entityType, sourceKey: d.sourceKey, fields: d.fields, raw: d.raw, xpath: d.lineage.xpath, issues: d.issues, status: d.status }));
}

describe("MIG-04: Tally adapter (§65.4)", () => {
  const xml = buildXml();

  beforeAll(async () => {
    await dbConnect();
    await MigrationStaging.init();
  });
  beforeEach(async () => {
    currentSession = { user: { id: USER, role: "admin", tenantId: TENANT } };
    await Promise.all([MigrationProject.deleteMany({}), MigrationFile.deleteMany({}), MigrationStaging.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
  });

  it("AC-MIG-04a: GT-MIG-TALLY (25 ledgers, 200 vouchers) stages a trial balance equal to Tally's TB", async () => {
    const { project, file } = await stage("GT", Buffer.from(xml, "utf8"), 4093);
    expect(file.stage).toMatchObject({ status: "staged", withIssues: 0 });
    expect(await MigrationStaging.countDocuments({ projectId: project._id, entityType: "ledger" })).toBe(25);
    expect(await MigrationStaging.countDocuments({ projectId: project._id, entityType: "voucher" })).toBe(200);
    for (const [type, n] of [["group", 1], ["unit", 1], ["godown", 1], ["stock_group", 1], ["stock_item", 2], ["voucher_type", 6]] as const) {
      expect(await MigrationStaging.countDocuments({ projectId: project._id, entityType: type })).toBe(n);
    }

    const staged = await stagedTallyTrialBalance(TENANT, project._id);
    const tally = new Map(tallyTrialBalance().map((r) => [r.ledger, Number(parseMoney(r.closingDebit || `${r.closingCredit} Cr`)!.minor)]));
    expect(Object.fromEntries(staged)).toEqual(Object.fromEntries(tally));
    expect([...staged.values()].reduce((a, b) => a + b, 0)).toBe(0);
    expect(tally.size).toBeGreaterThan(20);

    // Invoice-mode sales keep the sales ledger (inside the inventory entry), the bill and the godown.
    const sale = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "gt-mig-tally-1" }).lean();
    const f = sale!.fields as { voucherType: string; date: string; lines: Array<{ ledger: string; bills: unknown[] }>; inventory: Array<{ item: string; batches: Array<{ godown: string }> }> };
    expect(f).toMatchObject({ voucherType: "Sales", date: "2025-04-01" });
    expect(f.lines.map((l) => l.ledger)).toContain("Sales @ 18%");
    expect(f.lines[0].bills).toEqual([expect.objectContaining({ name: "S/1", billType: "New Ref" })]);
    expect(f.inventory[0].batches[0].godown).toBe("Main Location");
    const cancelled = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "gt-mig-tally-101" }).lean();
    expect(cancelled?.fields).toMatchObject({ cancelled: true });
    const journal = await MigrationStaging.findOne({ projectId: project._id, sourceKey: "gt-mig-tally-5" }).lean();
    expect(journal?.fields).toMatchObject({ narration: "Salary for April <provision> & arrears" });
    expect(buildVouchers()).toHaveLength(200);
    expect(LEDGERS).toHaveLength(25);
  });

  it("AC-MIG-04b: the same file in UTF-8, UTF-16 LE and UTF-16 BE (odd chunk sizes) gives identical staging", async () => {
    const a = await stage("utf8", Buffer.from(xml, "utf8"), 65_536);
    const b = await stage("utf16le", utf16le(xml), 333);
    const c = await stage("utf16be", utf16be(xml), 1001);
    expect(a.file.encoding).toBe("utf-8");
    expect(b.file.encoding).toBe("utf-16le");
    expect(c.file.encoding).toBe("utf-16be");
    const sa = await snapshot(a.project._id);
    expect(sa.length).toBe(237);
    expect(await snapshot(b.project._id)).toEqual(sa);
    expect(await snapshot(c.project._id)).toEqual(sa);
    // Tally also saves UTF-16 LE without a BOM.
    const d = await stage("utf16le-nobom", Buffer.from(xml.replace(/^<\?xml[^>]*\?>\n/, ""), "utf16le"), 777);
    expect(d.file.encoding).toBe("utf-16le");
    expect(await snapshot(d.project._id)).toEqual(sa);
  });

  it("AC-MIG-04c: Shah &amp; Sons stages as \"Shah & Sons\"", async () => {
    const { project } = await stage("names", Buffer.from(xml, "utf8"));
    const ledger = await MigrationStaging.findOne({ projectId: project._id, entityType: "ledger", sourceKey: "Shah & Sons" }).lean();
    expect(ledger?.fields).toMatchObject({ name: "Shah & Sons", parent: "Sundry Debtors", gstin: "27AAAPS1234C1Z5", state: "Maharashtra", openingMinor: 11_800_000 });
    expect(await MigrationStaging.findOne({ projectId: project._id, entityType: "ledger", "fields.name": "Rao <Pune> & Co." }).lean()).toBeTruthy();
    expect(await MigrationStaging.countDocuments({ projectId: project._id, entityType: "voucher", "fields.party": "Shah & Sons" })).toBeGreaterThan(0);
    const godown = await MigrationStaging.findOne({ projectId: project._id, entityType: "godown" }).lean();
    expect(godown?.fields).toMatchObject({ name: "Main Location", parent: "Primary" });
  });

  it("flags a sign that disagrees with ISDEEMEDPOSITIVE and an unbalanced voucher", async () => {
    const bad = `<ENVELOPE><BODY><TALLYMESSAGE><VOUCHER><DATE>20250401</DATE><GUID>g1</GUID>
      <ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>100.00</AMOUNT></ALLLEDGERENTRIES.LIST>
      <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>90.00</AMOUNT></ALLLEDGERENTRIES.LIST>
      </VOUCHER></TALLYMESSAGE></BODY></ENVELOPE>`;
    const records = [];
    for await (const r of tallyRecords((async function* () { yield bad; })(), { sha256: "0".repeat(64), entityType: null })) records.push(r);
    expect(records).toHaveLength(1);
    expect(records[0].fields.lines).toEqual([expect.objectContaining({ ledger: "Cash", amountMinor: 10_000 }), expect.objectContaining({ ledger: "Sales", amountMinor: -9_000 })]);
    expect(records[0].issues.map((i) => i.code)).toEqual(["SIGN_MISMATCH", "VOUCHER_UNBALANCED"]);
  });

  it("orders, notes and memos, also under a custom voucher type, stay out of the trial balance as in Tally", async () => {
    const voucher = (guid: string, type: string, amount: string) => `<TALLYMESSAGE><VOUCHER><DATE>20250401</DATE><GUID>${guid}</GUID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME>
      <LEDGERENTRIES.LIST><LEDGERNAME>Shah</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${amount}</AMOUNT></LEDGERENTRIES.LIST>
      <LEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>${amount}</AMOUNT></LEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;
    const types = [["Export Order", "Sales Order"], ["Export Sales", "Sales"]].map(([n, p]) => `<TALLYMESSAGE><VOUCHERTYPE NAME="${n}"><PARENT>${p}</PARENT></VOUCHERTYPE></TALLYMESSAGE>`);
    const { project } = await stage("orders", Buffer.from(`<ENVELOPE><BODY>${types.join("")}${[
      voucher("s1", "Sales", "100.00"), voucher("s2", "Export Sales", "20.00"),
      voucher("o1", "Sales Order", "1000.00"), voucher("o2", "Export Order", "2000.00"), voucher("d1", "Delivery Note", "4000.00"), voucher("m1", "Memorandum", "8000.00"),
    ].join("")}</BODY></ENVELOPE>`));
    expect(Object.fromEntries(await stagedTallyTrialBalance(TENANT, project._id))).toEqual({ Shah: 12_000, Sales: -12_000 });
  });

  it("refuses malformed XML with 422 INVALID_XML", async () => {
    const project = await MigrationProject.create({ tenantId: TENANT, name: "bad", sourceSystem: "tally", owner: USER });
    const res = await uploadFile(
      new NextRequest(`http://x/api/migration/v2/projects/${project._id}/files?name=bad.xml`, { method: "POST", body: "<ENVELOPE><TALLYMESSAGE><LEDGER NAME=\"A\"></TALLYMESSAGE></ENVELOPE>" }),
      { params: Promise.resolve({ id: String(project._id) }) },
    );
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("INVALID_XML");
    expect(() => { const p = new SaxParser({ open() {}, close() {}, text() {} }); p.write("<A><B>"); p.end(); }).toThrow(XmlParseError);
  });
});
