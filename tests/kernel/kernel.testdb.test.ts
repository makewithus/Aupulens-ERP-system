/**
 * PLT-05 (CM03 pp. 7-9, 26-34): Shared Document Kernel integration tests against disposable replica set.
 * Covers PT-2 (400 STATE_FIELD, 409 INVALID_TRANSITION & race), PT-3 (transaction atomicity across doc + audit + outbox),
 * PT-4 (403 SOD_VIOLATION), 422 PERIOD_CLOSED, Idempotency-Key replay safety, append-only doc_audits, and timelines.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiEvent from "@/models/ai/AiEvent";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Project from "@/models/shared/Project";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import TransactionLock from "@/models/finance/TransactionLock";
import DocumentAudit from "@/models/shared/DocumentAudit";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import {
  KernelError,
  availableActions,
  createDocument,
  getDocumentTimeline,
  listDocTypes,
  patchDocument,
  transition,
  translateLegacyTransition,
} from "@/lib/kernel";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TENANT = "t-plt05-kernel";
const ALICE = { kind: "user" as const, id: new mongoose.Types.ObjectId().toString(), role: "finance", name: "Alice" };
const BOB = { kind: "user" as const, id: new mongoose.Types.ObjectId().toString(), role: "admin", name: "Bob" };

describe.skipIf(!run)("Shared Document Kernel (PLT-05)", () => {
  const vendorId = new mongoose.Types.ObjectId();
  const productId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      PurchaseOrder.init(),
      Project.init(),
      FiscalYearClose.init(),
      TransactionLock.init(),
      DocumentAudit.init(),
      DocTransitionRecord.init(),
      AiEvent.init(),
    ]);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([
      PurchaseOrder.deleteMany({}),
      Project.deleteMany({}),
      FiscalYearClose.deleteMany({}),
      TransactionLock.deleteMany({}),
      mongoose.connection.collection("doc_audits").deleteMany({}),
      DocTransitionRecord.deleteMany({}),
      AiEvent.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("registers the 9 core ERP document types", () => {
    const types = listDocTypes();
    for (const expected of [
      "projects.project",
      "purchase.order",
      "purchase.bill",
      "sales.order",
      "sales.quote",
      "sales.invoice",
      "inventory.transfer",
      "mfg.production_order",
      "hr.payroll_run",
    ]) {
      expect(types).toContain(expected);
    }
  });

  it("PT-2: rejects state fields in PATCH (400 STATE_FIELD) and illegal transitions (409 INVALID_TRANSITION)", async () => {
    const { doc, audit } = await createDocument({
      tenantId: TENANT,
      docType: "purchase.order",
      data: {
        name: "PO/2026/001",
        partnerId: vendorId,
        dateOrder: new Date("2026-06-15T10:00:00Z"),
        orderLines: [{ productId, name: "Lens", productQty: 2, priceUnit: 500, priceSubtotal: 1000 }],
      },
      actor: ALICE,
    });

    expect(doc.status).toBe("draft");
    expect(audit.action).toBe("create");

    await expect(
      patchDocument({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: String(doc._id),
        patch: { name: "PO/2026/001-R", status: "approved" },
        actor: ALICE,
      }),
    ).rejects.toMatchObject({ code: "STATE_FIELD", status: 400 });

    const patched = await patchDocument({
      tenantId: TENANT,
      docType: "purchase.order",
      docId: String(doc._id),
      patch: { name: "PO/2026/001-UPDATED" },
      actor: ALICE,
    });
    expect(patched.doc.name).toBe("PO/2026/001-UPDATED");
    expect(patched.doc.status).toBe("draft");

    // Skipping straight from draft -> approve violates graph -> 409 INVALID_TRANSITION
    await expect(
      transition({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: String(doc._id),
        action: "approve",
        actor: BOB,
        idempotencyKey: "k-skip-approve",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION", status: 409 });

    const invalidLegacy = (() => {
      try {
        translateLegacyTransition("purchase.order", "draft", "posted");
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(invalidLegacy).toBeInstanceOf(KernelError);
    expect((invalidLegacy as KernelError).status).toBe(409);
  });

  it("PT-4: enforces maker-checker SoD on approve and reports blocked actions in availableActions", async () => {
    const { doc } = await createDocument({
      tenantId: TENANT,
      docType: "purchase.order",
      data: {
        name: "PO/2026/002",
        partnerId: vendorId,
        dateOrder: new Date("2026-06-15T10:00:00Z"),
        orderLines: [{ productId, name: "Frame", productQty: 1, priceUnit: 1200, priceSubtotal: 1200 }],
      },
      actor: ALICE,
    });

    await transition({
      tenantId: TENANT,
      docType: "purchase.order",
      docId: String(doc._id),
      action: "submit",
      actor: ALICE,
      idempotencyKey: "submit-1",
    });

    // Alice created & submitted -> blocked on approve
    const aliceAvail = await availableActions(TENANT, "purchase.order", String(doc._id), ALICE);
    const aliceApprove = aliceAvail.actions.find((a) => a.action === "approve");
    expect(aliceApprove?.allowed).toBe(false);
    expect(aliceApprove?.blockedCode).toBe("SOD_VIOLATION");

    await expect(
      transition({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: String(doc._id),
        action: "approve",
        actor: ALICE,
        idempotencyKey: "approve-self",
      }),
    ).rejects.toMatchObject({ code: "SOD_VIOLATION", status: 403 });

    const bobAvail = await availableActions(TENANT, "purchase.order", String(doc._id), BOB);
    expect(bobAvail.actions.find((a) => a.action === "approve")?.allowed).toBe(true);

    const approved = await transition({
      tenantId: TENANT,
      docType: "purchase.order",
      docId: String(doc._id),
      action: "approve",
      actor: BOB,
      idempotencyKey: "approve-bob",
    });
    expect(approved.doc.status).toBe("approved");
    expect(approved.deduped).toBe(false);

    // Replaying same Idempotency-Key returns same state cleanly without extra audits
    const replayed = await transition({
      tenantId: TENANT,
      docType: "purchase.order",
      docId: String(doc._id),
      action: "approve",
      actor: BOB,
      idempotencyKey: "approve-bob",
    });
    expect(replayed.deduped).toBe(true);
    expect(replayed.doc.status).toBe("approved");

    const timeline = await getDocumentTimeline(TENANT, "purchase.order", String(doc._id));
    expect(timeline.audits.map((a) => a.action)).toEqual(["create", "submit", "approve"]);
    expect(timeline.events.length).toBeGreaterThanOrEqual(3);
  });

  it("PT-3: failure after document write / at outbox insert rolls back doc, audit, and outbox atomically", async () => {
    const { doc } = await createDocument({
      tenantId: TENANT,
      docType: "purchase.order",
      data: {
        name: "PO/2026/003",
        partnerId: vendorId,
        dateOrder: new Date("2026-06-15T10:00:00Z"),
        orderLines: [{ productId, name: "Case", productQty: 3, priceUnit: 300, priceSubtotal: 900 }],
      },
      actor: ALICE,
    });

    const eventsBefore = await AiEvent.countDocuments({ tenantId: TENANT, stream: "business" });
    const auditsBefore = await DocumentAudit.countDocuments({ tenantId: TENANT, docId: doc._id });

    vi.spyOn(AiEvent, "updateOne").mockRejectedValueOnce(new Error("simulated outbox failure"));

    await expect(
      transition({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: String(doc._id),
        action: "submit",
        actor: ALICE,
        idempotencyKey: "submit-fail",
      }),
    ).rejects.toThrow("simulated outbox failure");

    const freshPo = await PurchaseOrder.findById(doc._id).lean();
    expect(freshPo?.status).toBe("draft");
    expect(await AiEvent.countDocuments({ tenantId: TENANT, stream: "business" })).toBe(eventsBefore);
    expect(await DocumentAudit.countDocuments({ tenantId: TENANT, docId: doc._id })).toBe(auditsBefore);
    expect(await DocTransitionRecord.countDocuments({ tenantId: TENANT, docId: doc._id })).toBe(0);
  });

  it("blocks transitions in closed fiscal years (422 PERIOD_CLOSED) and concurrent races (409)", async () => {
    await expect(
      transition({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: new mongoose.Types.ObjectId().toString(),
        action: "submit",
        actor: ALICE,
        idempotencyKey: "   ",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED", status: 400 });

    const { doc } = await createDocument({
      tenantId: TENANT,
      docType: "purchase.order",
      data: {
        name: "PO/2026/004",
        partnerId: vendorId,
        dateOrder: new Date("2026-06-15T10:00:00Z"),
        orderLines: [{ productId, name: "Clip", productQty: 1, priceUnit: 200, priceSubtotal: 200 }],
      },
      actor: ALICE,
    });

    // Race two submit calls with distinct keys on the same document
    const [r1, r2] = await Promise.allSettled([
      transition({ tenantId: TENANT, docType: "purchase.order", docId: String(doc._id), action: "submit", actor: ALICE, idempotencyKey: "race-1" }),
      transition({ tenantId: TENANT, docType: "purchase.order", docId: String(doc._id), action: "submit", actor: ALICE, idempotencyKey: "race-2" }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });

    await transition({
      tenantId: TENANT,
      docType: "purchase.order",
      docId: String(doc._id),
      action: "approve",
      actor: BOB,
      idempotencyKey: "approve-4",
    });

    await FiscalYearClose.create({
      tenantId: TENANT,
      fiscalYear: "2026-27",
      status: "closed",
      closedAt: new Date(),
      closingJournalId: new mongoose.Types.ObjectId(),
    } as any);

    await expect(
      transition({
        tenantId: TENANT,
        docType: "purchase.order",
        docId: String(doc._id),
        action: "post",
        actor: BOB,
        idempotencyKey: "post-closed-fy",
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED", status: 422 });
  });

  it("enforces append-only immutability on doc_audits", async () => {
    const { doc } = await createDocument({
      tenantId: TENANT,
      docType: "projects.project",
      data: { name: "Audit Immutability Project" },
      actor: ALICE,
    });

    await expect(
      DocumentAudit.updateOne({ tenantId: TENANT, docId: doc._id }, { $set: { action: "tampered" } }),
    ).rejects.toThrow(/append-only/i);

    await expect(DocumentAudit.deleteOne({ tenantId: TENANT, docId: doc._id })).rejects.toThrow(/append-only/i);
  });
});
