/**
 * SCR-03 (PRD §61.13): a bill starts from a file or a sentence. What the preview shows is what approval posts, one document
 * makes one bill, and a failed save gives the document back. Real routes; only auth and the document model are mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let user: { id: string; tenantId: string; role: string; name: string; email: string };
let extraction: Record<string, unknown>;
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user })) }));
vi.mock("@/lib/docIntel/extractor", () => ({ extractDocument: vi.fn(async () => ({ ok: true, data: extraction })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import { BillProposalView } from "@/components/finance/bills/BillIntake";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import Organization from "@/models/admin/Organization";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import KillSwitch from "@/models/ai/KillSwitch";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import Customer from "@/models/sales/Customer";
import { POST as intake } from "@/app/api/finance/bills/intake/route";
import { POST as createBill } from "@/app/api/finance/bills/route";
import { PATCH as patchBill } from "@/app/api/finance/bills/[id]/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const [MAKER, CHECKER] = [new mongoose.Types.ObjectId().toString(), new mongoose.Types.ObjectId().toString()];
const DAY = "2026-11-10";
const VENDOR_GSTIN = "29AAAAA0000A1Z5";

const as = (T: string, id = MAKER, role = "finance") => (user = { id, tenantId: T, role, name: "U", email: "u@example.test" });
const req = (body: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const propose = async (body: unknown) => read(await intake(req(body)));
const save = async (draft: unknown) => read(await createBill(req(draft)));
const patch = async (id: string, body: unknown) => read(await patchBill(req(body, "PATCH"), { params: Promise.resolve({ id }) } as any));
async function upload(text = "invoice") {
  const form = new FormData();
  form.set("file", new File([text], "bill.txt", { type: "text/plain" }));
  return read(await intake(new NextRequest("http://localhost/x", { method: "POST", body: form })));
}
const bill = (over: Record<string, unknown> = {}) => ({
  vendorName: "Sharma Traders", vendorGstin: VENDOR_GSTIN, billNumber: "ST-101", billDate: DAY, dueDate: "2026-12-10", currency: "INR", poReference: "",
  lineItems: [{ description: "Office rent for November", quantity: 1, unitPrice: 10000, amount: 10000 }],
  subtotal: 10000, taxAmount: 1800, totalAmount: 11800, confidence: 0.95, ...over,
});

async function company(tag: string) {
  const T = `t-scr3-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: { state: "Maharashtra", gstin: "27BBBBB0000B1Z5" } });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(["trading"]) });
  await KillSwitch.collection.insertOne({ tenantId: T, scope: "tenant", targetKey: "*", active: true, reason: "AI off" } as any);
  as(T);
  return T;
}
/** Answers the account question, when there is one, with its first choice. */
async function answered(first: { json: any }, body: Record<string, unknown>) {
  if (!first.json.question) return { json: first.json, body };
  const next = { ...body, expenseAccountId: first.json.question.options[0].id };
  return { json: (await propose(next)).json, body: next };
}

describe.skipIf(!run)("SCR-03 bill intake", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([JournalEntry, Account, Invoice, Customer, ExtractedDocument].map((m: any) => m.init()));
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("an uploaded bill: the preview, with GST claimed, is exactly the journal approval posts, and it saves nothing", async () => {
    const T = await company("same");
    extraction = bill();
    const first = await upload();
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    const extractedDocumentId = first.json.draft.extractedDocumentId;
    expect(first.json.draft.gstInputEligible).toBe(false);
    const { json } = await answered(await propose({ extractedDocumentId, claimGst: true }), { extractedDocumentId, claimGst: true });
    expect(json.problem).toBeNull();
    expect(json.lines.every((l: any) => l.why)).toBe(true);
    expect(json.lines.some((l: any) => l.debitMinor === 180_000)).toBe(true); // inter-state: one IGST line
    expect(await Promise.all([Invoice.countDocuments({ tenantId: T }), Customer.countDocuments({ tenantId: T }), JournalEntry.countDocuments({ tenantId: T })])).toEqual([0, 0, 0]);

    const made = await save(json.draft);
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const id = made.json.item._id;
    expect((await patch(id, { poMatchStatus: "matched", state: "pending_approval" })).status).toBe(200);
    as(T, CHECKER);
    const approved = await patch(id, { state: "approved" });
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    const journal = await JournalEntry.findOne({ tenantId: T }).lean<any>();
    const accounts = new Map((await Account.find({ tenantId: T }).lean<any[]>()).map((a) => [String(a._id), a.code]));
    const shape = (rows: any[]) => rows.map((r) => r.join("|")).sort();
    expect(shape(journal.lineIds.map((l: any) => [accounts.get(String(l.accountId)), Math.round(l.debit * 100), Math.round(l.credit * 100)])))
      .toEqual(shape(json.lines.map((l: any) => [l.accountCode, l.debitMinor, l.creditMinor])));
    expect(await Customer.findOne({ tenantId: T }).lean()).toMatchObject({ gstin: VENDOR_GSTIN, header: { name: "Sharma Traders" } });
  }, 60_000);

  it("a save that fails gives the document back unlinked; the retry links it; the next save gets 409", async () => {
    const T = await company("claim");
    extraction = bill();
    const { draft } = (await upload()).json;
    const doc = () => ExtractedDocument.findById(draft.extractedDocumentId).lean<any>();
    const failing = vi.spyOn(Invoice, "create").mockRejectedValueOnce(new Error("disk full"));
    expect((await save(draft)).status).toBe(500);
    failing.mockRestore();
    expect((await doc()).status).toBe("extracted");
    expect((await doc()).createdRecordId).toBeUndefined();

    const both = await Promise.all([save(draft), save(draft)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const [only, ...more] = await Invoice.find({ tenantId: T }).lean<any[]>();
    expect(more).toHaveLength(0);
    expect(await doc()).toMatchObject({ status: "confirmed", createdRecordModel: "Invoice", createdRecordId: only._id });
    expect((await propose({ extractedDocumentId: draft.extractedDocumentId })).status).toBe(409);
  }, 60_000);

  it("a sentence finds the vendor in any letter case, warns of the duplicate, reuses the vendor's account and never adds a second vendor", async () => {
    const T = await company("dup");
    await Customer.create({ tenantId: T, header: { name: "Zed Metals", is_company: true }, createdBy: MAKER } as any);
    const body = { text: "Bill from zed metals ₹12,000 for sundry things", date: DAY };
    const first = await propose(body);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.question?.options.length).toBeGreaterThan(0); // nothing says which account, so it asks
    expect(first.json.lines).toBeNull();
    const { json } = await answered(first, body);
    expect(json.duplicate).toBeNull();
    expect(json.lines).toHaveLength(2);
    expect((await save({ ...json.draft, partnerId: undefined })).status).toBe(200);
    expect(await Customer.countDocuments({ tenantId: T })).toBe(1);

    const again = (await propose(body)).json;
    expect(again.duplicate.number).toMatch(/^BILL\//);
    expect(again.question).toBeNull();
    expect(again.lines[0].why).toBe("Used on 1 earlier bill from this vendor");
  }, 60_000);

  it("a locked period blocks sending, another company's document is not found, and other roles are refused", async () => {
    const T = await company("guard");
    extraction = bill();
    const { draft } = (await upload()).json;
    await TransactionLock.create({ tenantId: T, module: "purchases", isLocked: true, lockedUpToDate: new Date("2026-11-30"), createdBy: MAKER } as any);
    const locked = (await propose({ extractedDocumentId: draft.extractedDocumentId })).json;
    expect(locked.checks.find((c: any) => c.id === "period").status).toBe("fail");
    expect((await save(draft)).status).toBe(403);
    expect((await ExtractedDocument.findById(draft.extractedDocumentId).lean<any>()).status).toBe("extracted");

    await company("other");
    expect((await propose({ extractedDocumentId: draft.extractedDocumentId })).status).toBe(404);
    expect((await propose({ text: "   " })).status).toBe(400);
    expect((await propose({ text: "Bill from Zed for things" })).status).toBe(422);
    as(T, MAKER, "hr");
    expect((await propose({ text: "Bill from Zed ₹10 for rent" })).status).toBe(403);
  }, 60_000);
});

describe("SCR-03 screen", () => {
  const draft: any = { vendorName: "Sharma Traders", currencyId: "INR", invoiceDate: DAY, amountTax: 0, amountTotal: 12000, invoiceLines: [] };
  const view = (over: Record<string, unknown>, props = {}) => renderToStaticMarkup(createElement(BillProposalView, {
    proposal: { draft, lines: [{ accountCode: "619810", accountName: "Office Rent", debitMinor: 1_200_000, creditMinor: 0, why: "Used before" }], checks: [], question: null, problem: null, duplicate: null, ...over } as any,
    busy: false, onAnswer: () => {}, onSave: () => {}, onEdit: () => {}, ...props,
  }));
  const send = (html: string) => html.match(/<button[^>]*>[^<]*end for approval<\/button>/)![0];
  it("sends only an entry that was shown and passed, and names a duplicate decision", () => {
    expect(send(view({}))).not.toMatch(/ disabled=""/);
    expect(send(view({ lines: null }))).toMatch(/ disabled=""/);
    expect(send(view({ checks: [{ id: "period", label: "Period", status: "fail", value: "Locked" }] }))).toMatch(/ disabled=""/);
    expect(send(view({ duplicate: { id: "1", number: "BILL/1" } }))).toContain("Not a duplicate");
    expect(view({}, { hideAccountCodes: true })).not.toContain("619810");
  });
});
