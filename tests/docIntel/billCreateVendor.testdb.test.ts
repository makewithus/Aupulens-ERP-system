/**
 * C-23: Document Intelligence must not invent "Unknown Vendor" partners. A document with no vendor name and no GSTIN
 * is refused at confirm (422) and by createDraftBill; a vendor name matches an existing partner case-insensitively.
 * Real disposable MongoDB; only auth and the AI-runtime event emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import { DOC_INTEL_STATUS, DOC_INTEL_TYPE } from "@/lib/docIntel/extractionSchemas";
import { createDraftBill } from "@/lib/docIntel/billCreate";
import { POST as confirm } from "@/app/api/document-intelligence/[id]/confirm/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c23-docintel";
const USER = new mongoose.Types.ObjectId().toString();
const ctx = { tenantId: T, userId: USER };
const extraction = (o: Record<string, unknown> = {}) => ({
  vendorName: "", vendorGstin: "", billNumber: "B-1", billDate: "2026-11-01", dueDate: "", currency: "INR", poReference: "",
  lineItems: [{ description: "Widgets", quantity: 2, unitPrice: 500, amount: 1000 }], subtotal: 1000, taxAmount: 0, totalAmount: 1000, confidence: 90, ...o,
});
const counts = async () => ({ partners: await Customer.countDocuments({ tenantId: T }), bills: await Invoice.countDocuments({ tenantId: T }) });
const confirmDoc = async (ext: Record<string, unknown>) => {
  const doc = await ExtractedDocument.create({ tenantId: T, docType: DOC_INTEL_TYPE.VENDOR_BILL, fileName: "bill.pdf", status: DOC_INTEL_STATUS.EXTRACTED, extraction: ext, aiConfidence: 90, createdBy: USER });
  const res = await confirm({} as any, { params: Promise.resolve({ id: String(doc._id) }) });
  return { res, doc: await ExtractedDocument.findById(doc._id).lean() };
};

describe.skipIf(!run)("Document Intelligence vendor resolution (C-23)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
  });
  beforeEach(async () => { await Promise.all([Customer.deleteMany({ tenantId: T }), Invoice.deleteMany({ tenantId: T }), ExtractedDocument.deleteMany({ tenantId: T })]); });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

  it("no vendor name and no GSTIN: createDraftBill refuses and writes nothing", async () => {
    await expect(createDraftBill(extraction() as any, ctx)).rejects.toThrow(/vendor/i);
    expect(await counts()).toEqual({ partners: 0, bills: 0 });
    expect(await Customer.countDocuments({ "header.name": "Unknown Vendor" })).toBe(0);
  });

  it("confirm route: 422 for a document without a vendor; the document stays unconfirmed", async () => {
    const { res, doc } = await confirmDoc(extraction());
    expect(res.status).toBe(422);
    expect(doc!.status).toBe(DOC_INTEL_STATUS.EXTRACTED);
    expect(await counts()).toEqual({ partners: 0, bills: 0 });
  });

  it("confirm route: a total-only document (old rule accepted it) is now refused too", async () => {
    expect((await confirmDoc(extraction({ totalAmount: 500 }))).res.status).toBe(422);
  });

  it("confirm route: a document with a vendor still creates one draft bill", async () => {
    const { res, doc } = await confirmDoc(extraction({ vendorName: "Acme Supplies" }));
    expect(res.status).toBe(200);
    expect(doc!.status).toBe(DOC_INTEL_STATUS.CONFIRMED);
    expect(await counts()).toEqual({ partners: 1, bills: 1 });
    expect((await Invoice.findOne({ tenantId: T }).lean())!.state).toBe("draft");
  });

  it("a vendor name matches an existing partner regardless of case and spacing", async () => {
    const existing = await Customer.create({ tenantId: T, createdBy: USER, header: { name: "Acme Supplies", displayName: "Acme Supplies", is_company: true } });
    const r = await createDraftBill(extraction({ vendorName: "  ACME supplies " }) as any, ctx);
    expect(String(r.partnerId)).toBe(String(existing._id));
    expect((await counts()).partners).toBe(1);
  });

  it("the name match is exact, not a prefix, and regex characters are literal", async () => {
    await Customer.create({ tenantId: T, createdBy: USER, header: { name: "Acme Supplies Pvt", displayName: "x", is_company: true } });
    await createDraftBill(extraction({ vendorName: "Acme Supplies" }) as any, ctx);
    expect((await counts()).partners).toBe(2);
    await createDraftBill(extraction({ vendorName: "A+B (India) [1]" }) as any, ctx);
    await createDraftBill(extraction({ vendorName: "a+b (india) [1]" }) as any, ctx);
    expect((await counts()).partners).toBe(3);
  });

  it("GSTIN only: matched by GSTIN, or a partner named after the GSTIN (never Unknown Vendor)", async () => {
    const gst = "27ABCDE1234F1Z5";
    const first = await createDraftBill(extraction({ vendorGstin: gst.toLowerCase() }) as any, ctx);
    const second = await createDraftBill(extraction({ vendorGstin: gst }) as any, ctx);
    expect(String(second.partnerId)).toBe(String(first.partnerId));
    expect((await Customer.findById(first.partnerId).lean())!.header.name).toBe(gst);
  });

  it("C-43: simultaneous confirms of one document create exactly one draft bill", async () => {
    const doc = await ExtractedDocument.create({ tenantId: T, docType: DOC_INTEL_TYPE.VENDOR_BILL, fileName: "bill.pdf", status: DOC_INTEL_STATUS.EXTRACTED, extraction: extraction({ vendorName: "Race Supplies" }), aiConfidence: 90, createdBy: USER });
    const results = await Promise.all(Array.from({ length: 5 }, () => confirm({} as any, { params: Promise.resolve({ id: String(doc._id) }) })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(await counts()).toEqual({ partners: 1, bills: 1 });
    const after = await ExtractedDocument.findById(doc._id).lean();
    expect(after!.status).toBe(DOC_INTEL_STATUS.CONFIRMED);
    expect(String(after!.createdRecordId)).toBe(String((await Invoice.findOne({ tenantId: T }).lean())!._id));
  });

  it("C-43: a confirm that fails while creating the bill releases the document for a retry", async () => {
    const doc = await ExtractedDocument.create({ tenantId: T, docType: DOC_INTEL_TYPE.VENDOR_BILL, fileName: "bill.pdf", status: DOC_INTEL_STATUS.EXTRACTED, extraction: extraction({ vendorName: "Flaky Supplies" }), aiConfidence: 90, createdBy: USER });
    const spy = vi.spyOn(Invoice, "create").mockRejectedValueOnce(new Error("simulated bill write failure"));
    await expect(confirm({} as any, { params: Promise.resolve({ id: String(doc._id) }) })).rejects.toThrow(/simulated/);
    spy.mockRestore();
    expect((await ExtractedDocument.findById(doc._id).lean())!.status).toBe(DOC_INTEL_STATUS.EXTRACTED);
    expect((await confirm({} as any, { params: Promise.resolve({ id: String(doc._id) }) })).status).toBe(200);
    expect((await counts()).bills).toBe(1);
  });

  it("partners in another workspace are never matched", async () => {
    await Customer.create({ tenantId: "other-c23", createdBy: USER, header: { name: "Acme Supplies", displayName: "x", is_company: true } });
    const r = await createDraftBill(extraction({ vendorName: "Acme Supplies" }) as any, ctx);
    expect((await Customer.findById(r.partnerId).lean())!.tenantId).toBe(T);
  });
});
