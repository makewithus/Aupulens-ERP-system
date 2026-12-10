/**
 * INT-07 AC-INT-07a on a real disposable MongoDB replica set: a payment link Aupulens creates for an invoice carries
 * notes.invoice_id, and the payment that comes back for it matches that invoice by key 1 (Trade receivables of its
 * customer, source = the invoice). Razorpay is never called: fetch is mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import RawEvent from "@/models/shared/RawEvent";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { storeCredentials } from "@/lib/integrations/connectionService";
import { bodyStore } from "@/lib/connect/bodyStore";
import { runConnectWorker } from "@/lib/connect/worker";
import { createInvoicePaymentLink } from "@/lib/connect/outbound";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int07";
const USER = new mongoose.Types.ObjectId();
const CUSTOMER = new mongoose.Types.ObjectId();

describe.skipIf(!run)("Outbound references (INT-07)", () => {
  let conn: mongoose.Types.ObjectId;
  let invoiceId: string;
  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), Connection.init(), JournalEntry.init(), SalesInvoice.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER });
    await applyStartingChart({ tenantId: T, createdBy: String(USER), rows: inStartingChart(["ind-as"]) });
    const clearing = (await Account.create({ tenantId: T, code: "112901", accountCode: "112901", name: "Razorpay clearing", accountName: "Razorpay clearing", accountClass: "bank", isPosting: true, isActive: true }))._id;
    const c = await Connection.create({ tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.1.0", name: "Razorpay", mode: "test", webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER, settings: { clearingAccountId: clearing } });
    await storeCredentials(c, { keyId: "rzp_test_07", keySecret: "s" });
    await c.save();
    conn = c._id;
    invoiceId = String((await SalesInvoice.create({ tenantId: T, number: "INV-7001", customerId: CUSTOMER, status: "saved", taxableAmount: 1000, totalAmount: 1180, payments: [{ amount: 180, mode: "cash" }] }))._id);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-07a: the link carries notes.invoice_id and its payment matches the invoice by key 1", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "plink_07" }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    expect(await createInvoicePaymentLink(T, String(conn), invoiceId)).toEqual({ ok: true, providerId: "plink_07" });
    const sent = JSON.parse(String((f.mock.calls[0] as any)[1].body));
    expect(sent).toMatchObject({ amount: 100000, currency: "INR", reference_id: `inv-${invoiceId}-1`, notes: { invoice_id: invoiceId, invoice_number: "INV-7001" } });
    await expect(createInvoicePaymentLink("t-other", String(conn), invoiceId)).rejects.toThrow(/Connection not found/);

    // Razorpay reports the link paid: the delivered link carries the notes Aupulens sent.
    const body = JSON.stringify({
      entity: "event", event: "payment_link.paid", contains: ["payment_link", "order", "payment"], created_at: 1765350005,
      payload: { payment_link: { entity: { id: "plink_07", reference_id: sent.reference_id, notes: sent.notes } }, payment: { entity: { id: "pay_07", entity: "payment", amount: 100000, currency: "INR", status: "captured", notes: {}, created_at: 1765350000 } } },
    });
    const digest = crypto.createHash("sha256").update(body).digest("hex");
    await RawEvent.create({
      tenantId: T, entityId: T, connectionId: conn, provider: "razorpay", connectorVersion: "1.1.0", dedupeKey: "evt:Ev07", providerEventId: "Ev07", eventType: "payment_link.paid", objectType: "payment",
      objectId: "pay_07", receivedAt: new Date(), signature: { verdict: "valid" }, headers: { "x-razorpay-event-id": "Ev07" }, bodyRef: await bodyStore().put({ tenantId: T, connectionId: String(conn), digest }, body), bodyDigest: digest, nextAttemptAt: new Date(0),
    });
    await runConnectWorker({ owner: "W" });
    const j = (await JournalEntry.findOne({ tenantId: T, providerObjectId: "pay_07" }).lean<any>())!;
    const cr = j.lineIds.find((l: any) => l.credit > 0);
    expect(cr).toMatchObject({ credit: 1000, sourceDocument: "INV-7001" });
    expect(String(cr.partnerId)).toBe(String(CUSTOMER));
    expect(String(cr.sourceId)).toBe(invoiceId);
  });
});
