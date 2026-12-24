/**
 * JRN-01/02 (§61.12.7) through the real routes: party by account class, adjustments with a reason, EXP-AT-013 and
 * EXP-AT-014. Real disposable MongoDB (replica set); skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

const T = "tenant-jrn";
const USER = new mongoose.Types.ObjectId().toString();
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: USER, tenantId: T, role: "finance", name: "Asha", email: "a@test.local" } }) }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import { POST as create, GET as list } from "@/app/api/finance/journal-entries/route";
import { PATCH as patch } from "@/app/api/finance/journal-entries/[id]/route";
import { POST as reverse } from "@/app/api/finance/journal-entries/[id]/reverse/route";
import { POST as check } from "@/app/api/finance/journal-entries/check/route";
import { GET as parties } from "@/app/api/finance/opening-balances/parties/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const req = (body?: unknown) => makeRequest("http://localhost/x", { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const day = new Date().toISOString().slice(0, 10);

describe.skipIf(!run)("JRN-01/02 manual journals", () => {
  const acc: Record<string, string> = {};
  let sharma: string, customerOnly: string, billVendor: string, masterOnly: string;
  const line = (accountId: string, debit: number, credit: number, partnerId?: string) => ({ accountId, debit, credit, label: "t", ...(partnerId ? { partnerId } : {}) });
  const post = (lineIds: unknown[], extra: object = {}) => create(req({ header: { date: day, journalType: "general" }, status: "posted", lineIds, ...extra })).then(read);
  const adjust = { isAdjustment: true, adjustmentReason: "Vendor agreed to waive ₹1,000" };
  const owedToSharma = async () => {
    const [r] = await JournalEntry.aggregate([
      { $match: { tenantId: T, status: "posted" } }, { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": new mongoose.Types.ObjectId(acc.payables), "lineIds.partnerId": new mongoose.Types.ObjectId(sharma) } },
      { $group: { _id: null, net: { $sum: { $subtract: ["$lineIds.credit", "$lineIds.debit"] } } } },
    ]);
    return r?.net ?? 0;
  };

  beforeAll(async () => {
    await connectDB();
    const mk = async (key: string, accountName: string, accountClass: string, account_type: string) => {
      acc[key] = String((await Account.create({ tenantId: T, accountName, accountClass, account_type }))._id);
    };
    await mk("payables", "Trade payables", "trade_payable", "liability_payable");
    await mk("receivables", "Trade receivables", "trade_receivable", "asset_receivable");
    await mk("rent", "Rent", "other_expense", "expense");
    await mk("other", "Other income", "other_income", "income_other");
    await mk("bank", "HDFC", "bank", "asset_cash");
    sharma = String((await Vendor.create({ tenantId: T, createdBy: USER, name: "Sharma Traders", category: "Goods" } as any))._id);
    customerOnly = String((await Customer.create({ tenantId: T, createdBy: USER, header: { name: "Only A Customer" } } as any))._id);
    billVendor = String((await Customer.create({ tenantId: T, createdBy: USER, header: { name: "Vendor On A Bill" } } as any))._id);
    await Invoice.collection.insertOne({ tenantId: T, name: "BILL/1", moveType: "in_invoice", partnerId: new mongoose.Types.ObjectId(billVendor), state: "draft" } as any);
    const p = await Party.collection.insertOne({ tenantId: T, kind: "company", legalName: "Master Vendor", displayName: "Master Vendor", legacyRefs: { customerIds: [], vendorIds: [], crmAccountIds: [], employeeIds: [] } } as any);
    masterOnly = String(p.insertedId);
    await PartyRole.collection.insertOne({ tenantId: T, partyId: p.insertedId, role: "vendor", status: "active" } as any);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("EXP-AT-014: the vendor list has the vendor-only record and no customer-only record", async () => {
    const ids = async (type: string) => (await read(await parties(new Request(`http://localhost/x?type=${type}&all=1`)))).json.parties.map((p: any) => p.id);
    const vendors = await ids("vendor");
    expect(vendors).toEqual(expect.arrayContaining([sharma, billVendor, masterOnly]));
    expect(vendors).not.toContain(customerOnly);
    expect(await ids("customer")).not.toContain(sharma);
  });

  it("Trade payables posts only with a vendor and an explained adjustment, also in observe mode; a draft may wait", async () => {
    const before = await JournalEntry.countDocuments({ tenantId: T, status: "posted" });
    const lines = (partner?: string) => [line(acc.payables, 1000, 0, partner), line(acc.bank, 0, 1000)];
    for (const [lineIds, extra, says] of [
      [lines(), adjust, /vendor/],
      [lines(customerOnly), adjust, /vendor/],
      [lines(sharma), {}, /mark it as an adjustment/],
      [lines(sharma), { isAdjustment: true, adjustmentReason: "   " }, /reason/],
      [[line(acc.rent, 10, 0), line(acc.bank, 0, 10)], { isAdjustment: true }, /reason/],
    ] as const) {
      const r = await post(lineIds as any, extra);
      expect(r.status, JSON.stringify(r.json)).toBe(422);
      expect(r.json.error).toMatch(says);
    }
    expect(await JournalEntry.countDocuments({ tenantId: T, status: "posted" })).toBe(before);

    const draft = await create(req({ header: { date: day, journalType: "general" }, status: "draft", lineIds: lines() })).then(read);
    expect(draft.status, JSON.stringify(draft.json)).toBe(200);
    expect((await read(await patch(req({ status: "posted" }), params(draft.json._id)))).status).toBe(422);
    const done = await read(await patch(req({ status: "posted", lineIds: lines(sharma), ...adjust }), params(draft.json._id)));
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json).toMatchObject({ status: "posted", isAdjustment: true, adjustmentReason: adjust.adjustmentReason });
    // Undo it so the balance below starts from zero; the reversal keeps the tag.
    const undone = await read(await reverse(req(), params(draft.json._id)));
    expect(undone.json.reversalEntry).toMatchObject({ isAdjustment: true, adjustmentReason: adjust.adjustmentReason });
  });

  it.each(["other", "rent"])("EXP-AT-013: the ₹1,000 adjustment against %s checks clean, posts, balances and lowers Sharma Traders by ₹1,000", async (counter) => {
    await JournalEntry.collection.insertOne({ tenantId: T, status: "posted", header: { name: `SEED-${counter}`, date: new Date(), journalType: "purchase" }, lineIds: [
      { accountId: new mongoose.Types.ObjectId(acc.payables), partnerId: new mongoose.Types.ObjectId(sharma), debit: 0, credit: 5000 },
      { accountId: new mongoose.Types.ObjectId(acc.rent), debit: 5000, credit: 0 },
    ] } as any);
    const before = await owedToSharma();
    const lineIds = [line(acc.payables, 1000, 0, sharma), line(acc[counter], 0, 1000)];
    const checked = await read(await check(req({ header: { date: day }, lineIds, ...adjust })));
    expect(checked.json.violations).toEqual([]);
    const r = await post(lineIds, adjust);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ status: "posted", isAdjustment: true, adjustmentReason: adjust.adjustmentReason });
    expect(r.json.lineIds.reduce((s: number, l: any) => s + l.debit - l.credit, 0)).toBe(0);
    expect(await owedToSharma()).toBe(before - 1000);
  });

  it("a class with no party posts without one, and a party-master vendor is accepted and shown by name", async () => {
    expect((await post([line(acc.rent, 10, 0), line(acc.bank, 0, 10)])).status).toBe(200);
    const r = await post([line(acc.payables, 7, 0, masterOnly), line(acc.bank, 0, 7)], adjust);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const items = (await read(await list(makeRequest("http://localhost/x?limit=100")))).json.items;
    expect(items.find((i: any) => i._id === r.json._id).lineIds[0].partnerId.name).toBe("Master Vendor");
  });
});
