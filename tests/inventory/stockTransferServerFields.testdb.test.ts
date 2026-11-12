/**
 * MA-8: stock-transfer GRN, finance hand-off, inventory-check and backorder fields are server-owned. POST always creates
 * a draft and ignores them; the PATCH general update ignores them and an empty/null status; the QC sub-update and the
 * incoming transitions (GRN on approval, finance notified on close) still set them. Real disposable MongoDB (standalone
 * is enough); only auth is mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import StockTransfer from "@/models/inventory/StockTransfer";
import Stock from "@/models/inventory/Stock";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma8-transfers";
const USER = new mongoose.Types.ObjectId().toString();
const FORGED = { grnNumber: "GRN/FORGED/1", grnDate: "2020-01-01T00:00:00.000Z", financeNotified: true, inventoryChecked: true, backorderCreated: true };

const receipt = (extra: object = {}) => ({
  header: { name: `WH/IN/${new mongoose.Types.ObjectId()}`, operationType: "incoming", scheduledDate: new Date().toISOString() },
  operations_tab: [{ productId: new mongoose.Types.ObjectId().toString(), demand: 5, done: 5 }],
  ...extra,
});
const post = async (body: object) => {
  const { POST } = await import("@/app/api/inventory/operations/transfers/route");
  return POST(makeRequest("http://localhost/api/inventory/operations/transfers", { method: "POST", body: JSON.stringify(body) }));
};
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/inventory/operations/transfers/[id]/route");
  return PATCH(makeRequest(`http://localhost/api/inventory/operations/transfers/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
};
const load = async (id: unknown) => (await StockTransfer.findById(id).lean()) as any;
const createDraft = async () => (await (await post(receipt())).json()).transfer._id;
const untouched = (saved: any) => {
  expect(saved.grnNumber ?? null).toBeNull();
  expect(saved.grnDate ?? null).toBeNull();
  expect(saved).toMatchObject({ financeNotified: false, inventoryChecked: false, backorderCreated: false });
};

describe.skipIf(!run)("stock transfer server-owned fields (MA-8)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "inventory" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([StockTransfer.deleteMany({ tenantId: T }), Stock.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("POST creates a draft and ignores the server-owned fields", async () => {
    for (const status of ["posted", "closed", "approved"]) {
      const res = await post(receipt({ ...FORGED, status }));
      expect(res.status).toBe(201);
      const saved = await load((await res.json()).transfer._id);
      expect(saved.status).toBe("draft");
      untouched(saved);
    }
  });

  it("the general PATCH ignores the server-owned fields but still saves ordinary edits", async () => {
    const id = await createDraft();
    const res = await patch(id, { ...FORGED, "header.sourceDocument": "PO-77" });
    expect(res.status).toBe(200);
    const saved = await load(id);
    untouched(saved);
    expect(saved.header.sourceDocument).toBe("PO-77");
  });

  it("an empty or null status can't be written through the general PATCH", async () => {
    const id = await createDraft();
    for (const status of ["", null]) {
      expect((await patch(id, { status, "header.sourceDocument": "edited" })).status).toBe(200);
      expect((await load(id)).status).toBe("draft");
    }
  });

  it("QC and the incoming transitions still set GRN and the finance hand-off on the server", async () => {
    const id = await createDraft();
    expect((await patch(id, { status: "pending_approval" })).status).toBe(200);
    expect((await patch(id, { qcStatus: "passed", qcNotes: "ok" })).status).toBe(200);
    expect((await load(id)).qcStatus).toBe("passed");

    expect((await patch(id, { status: "approved", ...FORGED })).status).toBe(200);
    let saved = await load(id);
    expect(saved.grnNumber).toMatch(/^GRN\/\d{4}\/\d+/);
    expect(saved.grnNumber).not.toBe(FORGED.grnNumber);
    expect(Date.now() - new Date(saved.grnDate).getTime()).toBeLessThan(60_000);

    expect((await patch(id, { status: "posted" })).status).toBe(200);
    expect((await patch(id, { status: "closed" })).status).toBe(200);
    saved = await load(id);
    expect(saved).toMatchObject({ status: "closed", financeNotified: true });
  });

  it("C-45: a form save that resends the current status is an edit; real invalid transitions are still refused", async () => {
    const id = await createDraft();
    // What the receipt form sends: the whole loaded record, with its unchanged status and read-only sub-statuses.
    const formSave = async (edit: object) => {
      const loaded = JSON.parse(JSON.stringify(await load(id)));
      return patch(id, { ...loaded, ...edit });
    };

    expect((await formSave({ header: { ...(await load(id)).header, sourceDocument: "PO-45" }, qcStatus: "passed" })).status).toBe(200);
    let saved = await load(id);
    expect(saved).toMatchObject({ status: "draft", header: { sourceDocument: "PO-45" } });
    expect(saved.qcStatus).not.toBe("passed");

    expect((await patch(id, { status: "posted" })).status).toBe(400);
    expect((await load(id)).status).toBe("draft");

    expect((await patch(id, { status: "pending_approval" })).status).toBe(200);
    expect((await formSave({ qcStatus: "passed", grnNumber: "GRN/FORGED/2" })).status).toBe(200);
    saved = await load(id);
    expect(saved).toMatchObject({ status: "pending_approval", qcStatus: "pending" });
    expect(saved.grnNumber ?? null).toBeNull();
    expect((await patch(id, { status: "approved" })).status).toBe(400); // QC gate still applies
  });
});
