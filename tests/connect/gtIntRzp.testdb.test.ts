/**
 * GT-INT-RZP (PRD §64.6 worked example, INT-06) on a real disposable MongoDB replica set. INV-1042 for Acme
 * (₹1,18,000) is paid through a payment link that carries notes.invoice_id (key 1, INT-07):
 *   J1 payment.captured  Dr Razorpay clearing / Cr Trade receivables, Acme   1,18,000.00
 *   J2 fee.charged       Dr gateway charges 2,000 + input GST pending 2B 360 / Cr clearing 2,360.00 (recon row, pulled)
 *   J3 payout.paid       Dr cash in transit / Cr clearing                     1,15,640.00 (settlement.processed, UTR)
 *   J4 bank.line         Dr HDFC / Cr cash in transit                         1,15,640.00 (same UTR; HDFC statement uploaded, INT-10)
 * AC-INT-06a: exactly these journals. AC-INT-06b: clearing (and in transit) end at 0. Razorpay is never called:
 * fetch is mocked for the recon pull. Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import RawEvent from "@/models/shared/RawEvent";
import Connection from "@/models/shared/Connection";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { storeCredentials } from "@/lib/integrations/connectionService";
import { bodyStore } from "@/lib/connect/bodyStore";
import { loadFixtures } from "@/lib/connect/harness";
import { runConnectWorker } from "@/lib/connect/worker";
import { pullObjects } from "@/lib/connect/poll";
import { postCanonicalEvents } from "@/lib/connect/postEvents";
import { ingestStatementFile } from "@/lib/connect/fileIngest";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-gt-int-rzp";
const USER = new mongoose.Types.ObjectId();
const CUSTOMER = new mongoose.Types.ObjectId();
const UTR = "HDFCR52025121012345";

const fixture = (file: string) => structuredClone(loadFixtures("razorpay").find((f) => f.file === file)!);

async function deliver(connId: unknown, body: Record<string, any>, eventId: string) {
  const text = JSON.stringify(body);
  const digest = crypto.createHash("sha256").update(text).digest("hex");
  const bodyRef = await bodyStore().put({ tenantId: T, connectionId: String(connId), digest }, text);
  await RawEvent.create({
    tenantId: T, entityId: T, connectionId: connId, provider: "razorpay", connectorVersion: "1.1.0", dedupeKey: `evt:${eventId}`, providerEventId: eventId,
    eventType: body.event, objectType: null, objectId: null, receivedAt: new Date(), signature: { verdict: "valid" },
    headers: { "x-razorpay-event-id": eventId }, bodyRef, bodyDigest: digest, nextAttemptAt: new Date(0),
  });
}

const lines = (j: any) => j.lineIds.map((l: any) => [String(l.accountId), l.debit, l.credit]);
async function balanceMinor(accountId: unknown) {
  const js = await JournalEntry.find({ tenantId: T, status: "posted", "lineIds.accountId": accountId }).lean<any[]>();
  return js.flatMap((j) => j.lineIds).filter((l) => String(l.accountId) === String(accountId)).reduce((s, l) => s + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);
}

describe.skipIf(!run)("GT-INT-RZP: Razorpay end to end (INT-06)", () => {
  let acc: Record<string, mongoose.Types.ObjectId>;
  let rzp: mongoose.Types.ObjectId;
  let invoiceId: string;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([RawEvent.init(), Connection.init(), CanonicalEvent.init(), JournalEntry.init(), SalesInvoice.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER });
    await applyStartingChart({ tenantId: T, createdBy: String(USER), rows: inStartingChart(["ind-as"]) });
    const mk = async (code: string, name: string, accountClass: string) => (await Account.create({ tenantId: T, code, accountCode: code, name, accountName: name, accountClass, isPosting: true, isActive: true }))._id;
    acc = {
      clearing: await mk("112901", "Razorpay clearing", "bank"),
      fee: await mk("619901", "Payment gateway charges", "other_expense"),
      transit: await mk("112903", "Cash in transit, Razorpay", "bank"),
      hdfc: await mk("110291", "HDFC current account", "bank"),
      pending2b: await mk("113291", "Input GST pending 2B", "tax_input"),
    };
    const c = await Connection.create({
      tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.1.0", name: "Razorpay", mode: "live", webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER,
      settings: { clearingAccountId: acc.clearing, feeAccountId: acc.fee, inTransitAccountId: acc.transit, bankAccountId: acc.hdfc },
    });
    await storeCredentials(c, { keyId: "rzp_test_gt", keySecret: "gt-secret", webhookSecret: "wh" });
    await c.save();
    rzp = c._id;
    invoiceId = String((await SalesInvoice.create({ tenantId: T, number: "INV-1042", customerId: CUSTOMER, status: "saved", taxableAmount: 100000, totalAmount: 118000 }))._id);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-06a/b: J1 to J4 exactly, and clearing and in transit end at zero", async () => {
    // J1: the payment link's payment names INV-1042 (key 1).
    const link = fixture("payment-link-paid.json");
    link.delivery.body = JSON.parse(JSON.stringify(link.delivery.body).replace("6650f0c0a1b2c3d4e5f60718", invoiceId));
    await deliver(rzp, link.delivery.body as Record<string, any>, "EvLink0001");
    // J3: settlement.processed with the UTR.
    await deliver(rzp, fixture("settlement-processed.json").delivery.body as Record<string, any>, "EvSetl0001");
    expect(await runConnectWorker({ owner: "W" })).toMatchObject({ claimed: 2, done: 2 });

    // J2: the recon row arrives by API pull (mocked), never by webhook.
    const reconRow = { entity_id: "pay_LINK0001", type: "payment", amount: 11800000, fee: 236000, tax: 36000, settlement_id: "setl_FIXTURE01", settlement_utr: UTR, settled_at: 1765440000 };
    const f = vi.fn(async () => new Response(JSON.stringify({ items: [reconRow] }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    expect(await pullObjects(T, String(rzp), "settlement_recon", "2025-12-11")).toMatchObject({ listed: 1, stored: 1 });
    expect(await pullObjects(T, String(rzp), "settlement_recon", "2025-12-11")).toMatchObject({ listed: 1, stored: 0 });
    expect((f.mock.calls[0] as any)[1].headers.Authorization).toBe(`Basic ${Buffer.from("rzp_test_gt:gt-secret").toString("base64")}`);
    expect(await runConnectWorker({ owner: "W" })).toMatchObject({ claimed: 1, done: 1 });

    // J4: the HDFC statement (INT-10) is uploaded; its NEFT line carries the settlement UTR. The other lines wait for matching.
    const bankConn = await Connection.create({ tenantId: T, entityId: T, connectorId: "bank_statement", connectorVersion: "1.0.0", name: "HDFC current", mode: "live", webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER, settings: { bankAccountId: acc.hdfc } });
    const hdfc = Buffer.from(String(loadFixtures("bank_statement").find((x) => x.file === "hdfc-csv.json")!.delivery.body));
    const unbalanced = Buffer.from(hdfc.toString().replace('"1,65,622.30",\n', '"1,65,622.31",\n'));
    expect(await ingestStatementFile({ tenantId: T, connectionId: String(bankConn._id), filename: "bad.csv", buffer: unbalanced })).toMatchObject({ status: 422, body: { error: "STATEMENT_REJECTED" } });
    expect(await RawEvent.countDocuments({ tenantId: T, connectionId: bankConn._id })).toBe(0); // AC-INT-10a: zero writes
    expect(await ingestStatementFile({ tenantId: "t-other", connectionId: String(bankConn._id), filename: "hdfc.csv", buffer: hdfc })).toMatchObject({ status: 404 });
    expect(await ingestStatementFile({ tenantId: T, connectionId: String(bankConn._id), filename: "hdfc.csv", buffer: hdfc })).toMatchObject({ status: 200, body: { format: "hdfc", lines: 3, stored: 3 } });
    expect(await ingestStatementFile({ tenantId: T, connectionId: String(bankConn._id), filename: "hdfc.csv", buffer: hdfc })).toMatchObject({ status: 200, body: { stored: 0, duplicates: 3 } });
    expect(await runConnectWorker({ owner: "W" })).toMatchObject({ claimed: 3, done: 3 });
    expect(await CanonicalEvent.countDocuments({ tenantId: T, type: "bank.line", connectionId: bankConn._id, state: "pending" })).toBe(2); // charges and the debit

    const ar = (await findRoleAccount(T, "ar_control"))!._id;
    const js = await JournalEntry.find({ tenantId: T, status: "posted" }).sort({ "header.date": 1, createdAt: 1 }).lean<any[]>();
    expect(js).toHaveLength(4);
    const byObj = (t: string) => js.find((j) => j.header.ref.includes(t))!;
    expect(lines(byObj("payment.captured"))).toEqual([[String(acc.clearing), 118000, 0], [String(ar), 0, 118000]]);
    expect(String(byObj("payment.captured").lineIds[1].partnerId)).toBe(String(CUSTOMER));
    expect(String(byObj("payment.captured").lineIds[1].sourceId)).toBe(invoiceId);
    expect(lines(byObj("fee.charged"))).toEqual([[String(acc.fee), 2000, 0], [String(acc.pending2b), 360, 0], [String(acc.clearing), 0, 2360]]);
    expect(lines(byObj("payout.paid"))).toEqual([[String(acc.transit), 115640, 0], [String(acc.clearing), 0, 115640]]);
    expect(lines(byObj("bank.line"))).toEqual([[String(acc.hdfc), 115640, 0], [String(acc.transit), 0, 115640]]);
    expect(js.every((j) => j.rawEventId && j.providerObjectId && j.ruleVersion)).toBe(true);

    expect(await balanceMinor(acc.clearing)).toBe(0); // AC-INT-06b: 1,18,000 − 2,360 − 1,15,640
    expect(await balanceMinor(acc.transit)).toBe(0);
    expect(await balanceMinor(acc.hdfc)).toBe(11564000);
  });

  it("a bank line without a matching payout posts nothing and waits for matching", async () => {
    const bankConn = { _id: new mongoose.Types.ObjectId(), tenantId: T, mode: "live" as const, cutoverAt: null, settings: {} };
    const out = await postCanonicalEvents({ rawEventId: new mongoose.Types.ObjectId(), conn: bankConn, events: [{
      type: "bank.line", tenantId: T, entityId: T, connectionId: String(bankConn._id), source: { provider: "hdfc_statement", objectType: "bank_line", objectId: "hdfc-x", eventId: null },
      occurredAt: "2025-12-12T05:00:00.000Z", amountMinor: 999, currency: "INR", fields: { utr: "NOPE" },
    }] });
    expect(out).toMatchObject({ status: "normalized" });
    expect((await CanonicalEvent.findOne({ tenantId: T, "source.objectId": "hdfc-x" }).lean())!.state).toBe("pending");
    expect(await JournalEntry.countDocuments({ tenantId: T, providerObjectId: "hdfc-x" })).toBe(0);
  });
});
